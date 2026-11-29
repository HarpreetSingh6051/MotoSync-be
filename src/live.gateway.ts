import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from "@nestjs/websockets";
import { Injectable, Logger } from "@nestjs/common";
import { Server, Socket } from "socket.io";
import { Prisma } from "@prisma/client";
import { plainToInstance } from "class-transformer";
import { IsIn, IsUUID, validateSync } from "class-validator";
import { RiderAuthService } from "./rider-auth/service";
import { RiderReads } from "./rider-auth/reads";
import { SupabaseService } from "./supabase/supabase.service";

export type HazardType = "pothole" | "police" | "accident" | "fuel";
export type CaptainCommand = "regroup" | "slow_down" | "rest_stop";

export class CaptainCommandDto {
  @IsUUID()
  packId!: string;

  @IsIn(["regroup", "slow_down", "rest_stop"])
  command!: CaptainCommand;
}

export interface LiveRiderTelemetry {
  id: string;
  name: string;
  lat: number;
  lng: number;
  heading: number;
  speedKmh: number;
  battery: number | null;
  lastSeenAt: string;
}

interface SocketMeta {
  userId: string;
  name: string;
  token: string;
  packIds: Set<string>;
  expiryTimer?: ReturnType<typeof setTimeout>;
  revalidateInterval?: ReturnType<typeof setInterval>;
}

function decodeJwtExpMs(token: string): number | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    ) as { exp?: number };
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

@Injectable()
@WebSocketGateway({
  namespace: "/live",
  cors: {
    origin: (origin, callback) => {
      const allowed = (process.env.CORS_ORIGIN || "http://localhost:5173,http://localhost:5174,http://localhost:8081")
        .split(",").map(value => value.trim());
      callback(null, !origin || allowed.includes(origin));
    },
    credentials: true,
  },
})
export class LiveGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(LiveGateway.name);
  private readonly packs = new Map<string, Map<string, LiveRiderTelemetry>>();
  // Per-pack, per-user active socket IDs so presence survives single-device disconnect
  private readonly roomConnections = new Map<string, Map<string, Set<string>>>();
  private readonly socketMeta = new Map<string, SocketMeta>();
  private readonly socketsById = new Map<string, Socket>();
  private readonly lastPersist = new Map<string, number>();

  constructor(
    private readonly authService: RiderAuthService,
    private readonly reads: RiderReads,
    private readonly db: SupabaseService,
  ) {}

  private clearTimers(meta?: SocketMeta) {
    if (!meta) return;
    if (meta.expiryTimer) clearTimeout(meta.expiryTimer);
    if (meta.revalidateInterval) clearInterval(meta.revalidateInterval);
    meta.expiryTimer = undefined;
    meta.revalidateInterval = undefined;
  }

  private addRoomConnection(packId: string, userId: string, socketId: string) {
    if (!this.roomConnections.has(packId)) {
      this.roomConnections.set(packId, new Map());
    }
    const users = this.roomConnections.get(packId)!;
    if (!users.has(userId)) {
      users.set(userId, new Set());
    }
    users.get(userId)!.add(socketId);
  }

  private removeRoomConnection(packId: string, userId: string, socketId: string): boolean {
    const users = this.roomConnections.get(packId);
    if (!users) return true;
    const set = users.get(userId);
    if (!set) return true;
    set.delete(socketId);
    if (set.size === 0) {
      users.delete(userId);
      if (users.size === 0) this.roomConnections.delete(packId);
      return true;
    }
    return false;
  }

  async handleConnection(client: Socket) {
    try {
      const rawToken =
        (client.handshake.auth?.token as string | undefined) ||
        client.handshake.headers.authorization?.replace(/^Bearer\s+/i, "");
      if (!rawToken) {
        client.disconnect(true);
        return;
      }
      const session = await this.authService.identity(`Bearer ${rawToken}`);
      const meta: SocketMeta = {
        userId: session.accountId,
        name: session.account?.name || "Rider",
        token: rawToken,
        packIds: new Set(),
      };
      this.socketMeta.set(client.id, meta);
      this.socketsById.set(client.id, client);

      const expMs = decodeJwtExpMs(rawToken);
      if (expMs != null) {
        const delay = Math.max(25, expMs - Date.now() + 25);
        meta.expiryTimer = setTimeout(() => {
          void this.ensureSessionValid(client, meta);
        }, delay);
        meta.expiryTimer.unref?.();
      }
      meta.revalidateInterval = setInterval(() => {
        void this.ensureSessionValid(client, meta);
      }, 5_000);
      meta.revalidateInterval.unref?.();
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    const meta = this.socketMeta.get(client.id);
    this.socketsById.delete(client.id);
    if (!meta) return;
    this.clearTimers(meta);

    for (const packId of meta.packIds) {
      const wasLastSocket = this.removeRoomConnection(
        packId,
        meta.userId,
        client.id,
      );
      if (wasLastSocket) {
        const room = this.packs.get(packId);
        if (room) {
          room.delete(meta.userId);
          if (room.size === 0) this.packs.delete(packId);
        }
        this.server?.to(`pack:${packId}`).emit("rider_left", {
          packId,
          riderId: meta.userId,
        });
      }
    }
    this.socketMeta.delete(client.id);
  }

  private async ensureSessionValid(client: Socket, meta: SocketMeta) {
    try {
      await this.authService.identity(`Bearer ${meta.token}`);
      for (const packId of meta.packIds) {
        if (!(await this.hasLiveParticipation(meta.userId, packId))) {
          await this.revokeSocketAll(client, "live_access_revoked");
          return false;
        }
      }
      return true;
    } catch {
      await this.revokeSocketAll(client, "session_expired");
      return false;
    }
  }

  private async revokeSocketAll(client: Socket, reason: string) {
    const meta = this.socketMeta.get(client.id);
    if (!meta) return;
    this.clearTimers(meta);

    for (const packId of Array.from(meta.packIds)) {
      await client.leave(`pack:${packId}`);
      const wasLast = this.removeRoomConnection(packId, meta.userId, client.id);
      if (wasLast) {
        this.packs.get(packId)?.delete(meta.userId);
        this.server?.to(`pack:${packId}`).emit("rider_left", {
          packId,
          riderId: meta.userId,
        });
      }
    }
    meta.packIds.clear();
    client.emit("access_revoked", { reason });
    client.disconnect(true);
  }

  async revokePackAccess(packId: string, userId?: string) {
    const room = this.packs.get(packId);
    if (room) {
      if (userId) {
        room.delete(userId);
        if (room.size === 0) this.packs.delete(packId);
      } else {
        this.packs.delete(packId);
      }
    }

    const usersMap = this.roomConnections.get(packId);
    if (usersMap) {
      if (userId) usersMap.delete(userId);
      else usersMap.clear();
      if (usersMap.size === 0) this.roomConnections.delete(packId);
    }

    for (const [sockId, meta] of Array.from(this.socketMeta.entries())) {
      if (!meta.packIds.has(packId)) continue;
      if (userId && meta.userId !== userId) continue;
      meta.packIds.delete(packId);
      const sock = this.socketsById.get(sockId);
      if (sock) {
        sock.emit("access_revoked", { packId, reason: "membership_revoked" });
        await sock.leave(`pack:${packId}`);
        sock.disconnect(true);
      }
    }

    if (userId) {
      this.server?.to(`pack:${packId}`).emit("rider_left", {
        packId,
        riderId: userId,
      });
    }
  }

  private async hasLiveParticipation(userId: string, packId: string): Promise<boolean> {
    const access = await this.reads.list(
      userId,
      Prisma.sql`
        select 1 as ok
        from public.rides r
        join public.ride_participants rp
          on rp.ride_id = r.id and rp.user_id = ${userId}::uuid
        where r.id = ${packId}::uuid
          and r.status = 'ongoing'
          and rp.rsvp_status = 'going'
          and rp.live_active = true
        limit 1
      `,
    );
    return Array.isArray(access) && access.length > 0;
  }

  @SubscribeMessage("join_pack")
  async handleJoinPack(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { packId?: string },
  ) {
    const meta = this.socketMeta.get(client.id);
    const packId = payload?.packId;
    if (!meta || !packId) return { ok: false, error: "Invalid pack" };
    if (!(await this.ensureSessionValid(client, meta))) {
      return { ok: false, error: "Session expired" };
    }

    const liveAllowed = await this.hasLiveParticipation(meta.userId, packId);
    if (!liveAllowed) {
      return { ok: false, error: "Explicit live ride participation required" };
    }

    await client.join(`pack:${packId}`);
    meta.packIds.add(packId);
    const prevCount = this.roomConnections.get(packId)?.get(meta.userId)?.size ?? 0;
    this.addRoomConnection(packId, meta.userId, client.id);

    const riders = Array.from(this.packs.get(packId)?.values() ?? []);
    client.emit("pack_snapshot", { packId, riders });
    if (prevCount === 0) {
      this.server?.to(`pack:${packId}`).emit("rider_joined", {
        packId,
        riderId: meta.userId,
        name: meta.name,
      });
    }
    return { ok: true };
  }

  @SubscribeMessage("leave_pack")
  async handleLeavePack(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { packId?: string },
  ) {
    const meta = this.socketMeta.get(client.id);
    const packId = payload?.packId;
    if (!meta || !packId) return;
    await client.leave(`pack:${packId}`);
    meta.packIds.delete(packId);
    const wasLast = this.removeRoomConnection(packId, meta.userId, client.id);
    if (wasLast) {
      this.packs.get(packId)?.delete(meta.userId);
      this.server?.to(`pack:${packId}`).emit("rider_left", {
        packId,
        riderId: meta.userId,
      });
    }
  }

  @SubscribeMessage("location_update")
  async handleLocationUpdate(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      packId?: string;
      lat?: number;
      lng?: number;
      heading?: number;
      speedKmh?: number;
      battery?: number | null;
    },
  ) {
    const meta = this.socketMeta.get(client.id);
    const packId = payload?.packId;
    if (!meta || !packId || !meta.packIds.has(packId)) {
      return { ok: false, error: "Not in live pack room" };
    }
    if (!(await this.ensureSessionValid(client, meta))) {
      return { ok: false, error: "Session expired" };
    }
    if (!(await this.hasLiveParticipation(meta.userId, packId))) {
      await this.revokePackAccess(packId, meta.userId);
      return { ok: false, error: "Live participation revoked" };
    }

    const lat = Number(payload.lat);
    const lng = Number(payload.lng);
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return { ok: false, error: "Invalid coordinates" };
    }

    const telemetry: LiveRiderTelemetry = {
      id: meta.userId,
      name: meta.name,
      lat,
      lng,
      heading: Number.isFinite(Number(payload.heading))
        ? Number(payload.heading)
        : 0,
      speedKmh: Math.max(0, Math.round(Number(payload.speedKmh) || 0)),
      battery:
        payload.battery != null && Number.isFinite(Number(payload.battery))
          ? Math.max(0, Math.min(100, Math.round(Number(payload.battery))))
          : null,
      lastSeenAt: new Date().toISOString(),
    };

    if (!this.packs.has(packId)) this.packs.set(packId, new Map());
    this.packs.get(packId)!.set(meta.userId, telemetry);

    this.server?.to(`pack:${packId}`).emit("rider_location", {
      packId,
      rider: telemetry,
    });

    const throttleKey = `${packId}:${meta.userId}`;
    const now = Date.now();
    if (now - (this.lastPersist.get(throttleKey) ?? 0) >= 10000) {
      this.lastPersist.set(throttleKey, now);
      this.db
        .getAdminClient()
        .from("ride_participants")
        .update({
          last_coords: `SRID=4326;POINT(${lng} ${lat})`,
          current_speed_kmh: telemetry.speedKmh,
          updated_at: telemetry.lastSeenAt,
        })
        .eq("ride_id", packId)
        .eq("user_id", meta.userId)
        .then(({ error }) => {
          if (error) this.logger.warn(`Failed to persist telemetry: ${error.message}`);
        });
    }
    return { ok: true };
  }

  @SubscribeMessage("hazard_ping")
  async handleHazardPing(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: { packId?: string; type?: HazardType; lat?: number; lng?: number },
  ) {
    const meta = this.socketMeta.get(client.id);
    const packId = payload?.packId;
    if (!meta || !packId || !meta.packIds.has(packId)) {
      return { ok: false, error: "Not in live pack room" };
    }
    if (!(await this.ensureSessionValid(client, meta))) {
      return { ok: false, error: "Session expired" };
    }

    this.broadcastHazard(packId, {
      id: `live-${Date.now()}`,
      rideId: packId,
      type: payload.type || "pothole",
      lat: Number.isFinite(Number(payload.lat)) ? Number(payload.lat) : null,
      lng: Number.isFinite(Number(payload.lng)) ? Number(payload.lng) : null,
      reporterName: meta.name,
      createdAt: new Date().toISOString(),
    });
    return { ok: true };
  }

  @SubscribeMessage("sos_alert")
  async handleSosAlert(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { packId?: string; lat?: number; lng?: number },
  ) {
    const meta = this.socketMeta.get(client.id);
    const packId = payload?.packId;
    if (!meta || !packId || !meta.packIds.has(packId)) {
      return { ok: false, error: "Not in live pack room" };
    }
    if (!(await this.ensureSessionValid(client, meta))) {
      return { ok: false, error: "Session expired" };
    }

    this.server?.to(`pack:${packId}`).emit("sos_triggered", {
      packId,
      riderId: meta.userId,
      riderName: meta.name,
      lat: Number.isFinite(Number(payload.lat)) ? Number(payload.lat) : null,
      lng: Number.isFinite(Number(payload.lng)) ? Number(payload.lng) : null,
      createdAt: new Date().toISOString(),
    });
    return { ok: true };
  }

  @SubscribeMessage("captain_command")
  async handleCaptainCommand(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { packId?: string; command?: CaptainCommand },
  ) {
    const meta = this.socketMeta.get(client.id);
    if (!meta) return { ok: false, error: "Unauthorized" };
    if (!(await this.ensureSessionValid(client, meta))) {
      return { ok: false, error: "Session expired" };
    }

    const dto = plainToInstance(CaptainCommandDto, payload ?? {});
    const errors = validateSync(dto);
    if (errors.length > 0) {
      return { ok: false, error: "Invalid captain command" };
    }

    const packId = dto.packId;
    if (!meta.packIds.has(packId)) {
      return { ok: false, error: "Not joined to this pack room" };
    }

    const authRows = await this.reads.list(
      meta.userId,
      Prisma.sql`
        select
          r.captain_id as "captainId",
          rp.formation_role as "formationRole",
          rp.rsvp_status as "rsvpStatus",
          rp.live_active as "liveActive"
        from public.rides r
        left join public.ride_participants rp
          on rp.ride_id = r.id and rp.user_id = ${meta.userId}::uuid
        where r.id = ${packId}::uuid
          and r.status = 'ongoing'
        limit 1
      `,
    );
    const row = Array.isArray(authRows)
      ? (authRows[0] as
          | {
              captainId?: string;
              formationRole?: string;
              rsvpStatus?: string;
              liveActive?: boolean;
            }
          | undefined)
      : undefined;

    if (!row) {
      return { ok: false, error: "Pack not found or ended" };
    }

    const isCaptain =
      row.captainId === meta.userId && row.liveActive === true && row.rsvpStatus === "going";
    const isSweep =
      row.rsvpStatus === "going" &&
      row.liveActive === true &&
      row.formationRole === "Tail Sweep";

    if (!isCaptain && !isSweep) {
      return { ok: false, error: "Road Captain or Tail Sweep permissions required" };
    }
    if (isSweep && !isCaptain && dto.command !== "regroup") {
      return { ok: false, error: "Tail Sweep may issue regroup only" };
    }

    this.server?.to(`pack:${packId}`).emit("captain_signal", {
      packId,
      command: dto.command,
      senderName: meta.name,
      createdAt: new Date().toISOString(),
    });
    return { ok: true };
  }

  getLiveRiders(packId: string): LiveRiderTelemetry[] {
    return Array.from(this.packs.get(packId)?.values() ?? []);
  }

  getActiveSocketCount(packId: string, userId?: string): number {
    const users = this.roomConnections.get(packId);
    if (!users) return 0;
    if (userId) return users.get(userId)?.size ?? 0;
    let total = 0;
    for (const set of users.values()) total += set.size;
    return total;
  }

  broadcastHazard(
    packId: string,
    hazard: {
      id: string;
      rideId: string;
      type: HazardType;
      lat: number | null;
      lng: number | null;
      reporterName: string;
      createdAt: string;
    },
  ) {
    this.server?.to(`pack:${packId}`).emit("hazard_reported", hazard);
  }
}
