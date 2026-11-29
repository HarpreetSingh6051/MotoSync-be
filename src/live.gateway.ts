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
import { RiderAuthService } from "./rider-auth/service";
import { RiderReads } from "./rider-auth/reads";
import { SupabaseService } from "./supabase/supabase.service";

export type HazardType = "pothole" | "police" | "accident" | "fuel";
export type CaptainCommand = "regroup" | "slow_down" | "rest_stop";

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

@Injectable()
@WebSocketGateway({
  namespace: "/live",
  cors: { origin: true, credentials: true },
})
export class LiveGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(LiveGateway.name);
  private readonly packs = new Map<string, Map<string, LiveRiderTelemetry>>();
  private readonly socketMeta = new Map<
    string,
    { userId: string; name: string; packIds: Set<string> }
  >();
  private readonly lastPersist = new Map<string, number>();

  constructor(
    private readonly authService: RiderAuthService,
    private readonly reads: RiderReads,
    private readonly db: SupabaseService,
  ) {}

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
      this.socketMeta.set(client.id, {
        userId: session.accountId,
        name: session.account?.name || "Rider",
        packIds: new Set(),
      });
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    const meta = this.socketMeta.get(client.id);
    if (!meta) return;
    for (const packId of meta.packIds) {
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
    this.socketMeta.delete(client.id);
  }

  @SubscribeMessage("join_pack")
  async handleJoinPack(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { packId?: string },
  ) {
    const meta = this.socketMeta.get(client.id);
    const packId = payload?.packId;
    if (!meta || !packId) return { ok: false, error: "Invalid pack" };

    const access = await this.reads.list(
      meta.userId,
      Prisma.sql`select id from public.rides where id = ${packId}::uuid limit 1`,
    );
    if (!Array.isArray(access) || !access.length) {
      return { ok: false, error: "Pack not accessible" };
    }

    await client.join(`pack:${packId}`);
    meta.packIds.add(packId);
    const riders = Array.from(this.packs.get(packId)?.values() ?? []);
    client.emit("pack_snapshot", { packId, riders });
    this.server?.to(`pack:${packId}`).emit("rider_joined", {
      packId,
      riderId: meta.userId,
      name: meta.name,
    });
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
    this.packs.get(packId)?.delete(meta.userId);
    this.server?.to(`pack:${packId}`).emit("rider_left", {
      packId,
      riderId: meta.userId,
    });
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
    if (!meta || !packId || !meta.packIds.has(packId)) return;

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
      return;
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
  }

  @SubscribeMessage("hazard_ping")
  handleHazardPing(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: { packId?: string; type?: HazardType; lat?: number; lng?: number },
  ) {
    const meta = this.socketMeta.get(client.id);
    const packId = payload?.packId;
    if (!meta || !packId || !meta.packIds.has(packId)) return;

    this.broadcastHazard(packId, {
      id: `live-${Date.now()}`,
      rideId: packId,
      type: payload.type || "pothole",
      lat: Number.isFinite(Number(payload.lat)) ? Number(payload.lat) : null,
      lng: Number.isFinite(Number(payload.lng)) ? Number(payload.lng) : null,
      reporterName: meta.name,
      createdAt: new Date().toISOString(),
    });
  }

  @SubscribeMessage("sos_alert")
  handleSosAlert(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { packId?: string; lat?: number; lng?: number },
  ) {
    const meta = this.socketMeta.get(client.id);
    const packId = payload?.packId;
    if (!meta || !packId || !meta.packIds.has(packId)) return;

    this.server?.to(`pack:${packId}`).emit("sos_triggered", {
      packId,
      riderId: meta.userId,
      riderName: meta.name,
      lat: Number.isFinite(Number(payload.lat)) ? Number(payload.lat) : null,
      lng: Number.isFinite(Number(payload.lng)) ? Number(payload.lng) : null,
      createdAt: new Date().toISOString(),
    });
  }

  @SubscribeMessage("captain_command")
  async handleCaptainCommand(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { packId?: string; command?: CaptainCommand },
  ) {
    const meta = this.socketMeta.get(client.id);
    const packId = payload?.packId;
    if (!meta || !packId || !payload?.command) return { ok: false };

    const authRows = await this.reads.list(
      meta.userId,
      Prisma.sql`
        select 1 as ok
        from public.rides r
        left join public.ride_participants rp
          on rp.ride_id = r.id and rp.user_id = ${meta.userId}::uuid
        where r.id = ${packId}::uuid
          and (r.captain_id = ${meta.userId}::uuid or rp.formation_role = 'Road Captain')
        limit 1
      `,
    );
    if (!Array.isArray(authRows) || !authRows.length) {
      return { ok: false, error: "Road Captain permissions required" };
    }

    this.server?.to(`pack:${packId}`).emit("captain_signal", {
      packId,
      command: payload.command,
      senderName: meta.name,
      createdAt: new Date().toISOString(),
    });
    return { ok: true };
  }

  getLiveRiders(packId: string): LiveRiderTelemetry[] {
    return Array.from(this.packs.get(packId)?.values() ?? []);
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
