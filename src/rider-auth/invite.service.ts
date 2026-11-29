import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { RiderDatabase } from "./database";

export interface ResolvedInvite {
  inviteId: string;
  rideId: string;
  packId: string | null;
}

const SHORT_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export function hashInviteSecret(secret: string): string {
  return createHash("sha256").update(secret.trim()).digest("hex");
}

function generateShortCode(length = 8): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += SHORT_CODE_ALPHABET[randomInt(0, SHORT_CODE_ALPHABET.length)];
  }
  return out;
}

@Injectable()
export class InviteService {
  private readonly rateHits = new Map<string, number[]>();

  constructor(private readonly db: RiderDatabase) {}

  assertRateLimit(key: string, maxRequests: number, windowMs = 60_000) {
    const now = Date.now();
    const prev = (this.rateHits.get(key) ?? []).filter((ts) => now - ts < windowMs);
    if (prev.length >= maxRequests) {
      throw new HttpException(
        "Too many invite attempts. Please wait a moment and try again.",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    prev.push(now);
    this.rateHits.set(key, prev);
  }

  async createInvite(
    rideId: string,
    createdBy: string,
    ttlHours = 168,
    maxUses: number | null = null,
    packId: string | null = null,
  ) {
    const secret = randomBytes(18).toString("base64url");
    const shortCode = generateShortCode(8);
    const secretDigest = hashInviteSecret(secret);
    const shortCodeDigest = hashInviteSecret(shortCode);
    const expiresAt = new Date(Date.now() + ttlHours * 3600_000);

    const rows = await this.db.$queryRaw<{ id: string; expiresAt: Date }[]>`
      insert into public.invites (
        ride_id,
        pack_id,
        secret_digest,
        short_code_digest,
        created_by,
        expires_at,
        max_uses
      )
      values (
        ${rideId}::uuid,
        ${packId}::uuid,
        ${secretDigest},
        ${shortCodeDigest},
        ${createdBy}::uuid,
        ${expiresAt},
        ${maxUses}
      )
      returning id, expires_at as "expiresAt"
    `;
    const row = rows[0];
    if (!row) {
      throw new BadRequestException("Could not create invite record.");
    }

    return {
      id: row.id,
      rideId,
      secret,
      shortCode,
      expiresAt: new Date(row.expiresAt).toISOString(),
    };
  }

  async revokeInvitesForRide(rideId: string) {
    await this.db.$executeRaw`
      update public.invites
      set revoked_at = now()
      where ride_id = ${rideId}::uuid
        and revoked_at is null
    `;
    return { ok: true, rideId, revoked: true };
  }

  extractSecret(raw: string): string {
    const trimmed = raw.trim();
    if (trimmed.includes("code=")) {
      return trimmed.split("code=").pop()?.split("&")[0]?.trim() || trimmed;
    }
    if (trimmed.includes("/join/")) {
      return trimmed.split("/join/").pop()?.split(/[?#]/)[0]?.trim() || trimmed;
    }
    return trimmed;
  }

  async resolveInvite(rawCode: string): Promise<ResolvedInvite> {
    const extracted = this.extractSecret(rawCode);
    if (!extracted || extracted.length < 8) {
      throw new BadRequestException({
        code: "invalid",
        message: "Enter a valid invite code.",
      });
    }

    const normalizedShort = extracted.toUpperCase();
    const digest = hashInviteSecret(extracted);
    const shortDigest = hashInviteSecret(normalizedShort);

    const rows = await this.db.$queryRaw<
      {
        id: string;
        rideId: string;
        packId: string | null;
        expiresAt: Date;
        revokedAt: Date | null;
        maxUses: number | null;
        useCount: number;
      }[]
    >`
      select
        id,
        ride_id as "rideId",
        pack_id as "packId",
        expires_at as "expiresAt",
        revoked_at as "revokedAt",
        max_uses as "maxUses",
        use_count as "useCount"
      from public.invites
      where secret_digest = ${digest}
         or short_code_digest = ${shortDigest}
      limit 1
    `;

    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        code: "invalid",
        message: "No active invite matched that code.",
      });
    }
    if (row.revokedAt) {
      throw new BadRequestException({
        code: "revoked",
        message: "This invite link has been revoked.",
      });
    }
    if (new Date(row.expiresAt).getTime() <= Date.now()) {
      throw new BadRequestException({
        code: "expired",
        message: "This invite link has expired.",
      });
    }
    if (row.maxUses != null && row.useCount >= row.maxUses) {
      throw new BadRequestException({
        code: "expired",
        message: "This invite has reached its usage limit.",
      });
    }

    return {
      inviteId: row.id,
      rideId: row.rideId,
      packId: row.packId,
    };
  }

  async joinRideAtomically(params: {
    rideId: string;
    userId: string;
    requireInviteOrPublic?: boolean;
    inviteId?: string | null;
  }) {
    const {
      rideId,
      userId,
      requireInviteOrPublic = true,
      inviteId = null,
    } = params;

    return this.db.$transaction(async (tx) => {
      const rideRows = await tx.$queryRaw<
        {
          id: string;
          title: string;
          status: string;
          maxRiders: number;
          captainId: string;
          visibility: string;
        }[]
      >`
        select
          id,
          title,
          status,
          max_riders as "maxRiders",
          captain_id as "captainId",
          visibility
        from public.rides
        where id = ${rideId}::uuid
        for update
      `;
      const ride = rideRows[0];
      if (!ride) {
        throw new NotFoundException({
          code: "invalid",
          message: "Ride not found.",
        });
      }
      if (ride.status === "completed" || ride.status === "cancelled") {
        throw new BadRequestException({
          code: "expired",
          message: "This ride has already ended.",
        });
      }

      const existingRows = await tx.$queryRaw<
        { rsvpStatus: string; formationRole: string }[]
      >`
        select rsvp_status as "rsvpStatus", formation_role as "formationRole"
        from public.ride_participants
        where ride_id = ${rideId}::uuid and user_id = ${userId}::uuid
        limit 1
      `;
      const existing = existingRows[0];

      if (ride.captainId === userId || existing?.rsvpStatus === "going") {
        throw new ConflictException({
          code: "already_joined",
          message: "You are already in this pack.",
          rideId: ride.id,
        });
      }

      if (
        requireInviteOrPublic &&
        ride.visibility !== "public" &&
        !inviteId &&
        !existing
      ) {
        throw new BadRequestException({
          code: "invite_required",
          message: "An active invite is required to join this private ride.",
        });
      }

      const countRows = await tx.$queryRaw<{ count: number }[]>`
        select count(*)::int as count
        from public.ride_participants
        where ride_id = ${rideId}::uuid and rsvp_status = 'going'
      `;
      const riderCount = Number(countRows[0]?.count ?? 0);
      if (riderCount >= Number(ride.maxRiders || 20)) {
        throw new BadRequestException({
          code: "pack_full",
          message: "This pack is already full.",
        });
      }

      if (inviteId) {
        const updated = await tx.$executeRaw`
          update public.invites
          set use_count = use_count + 1
          where id = ${inviteId}::uuid
            and ride_id = ${rideId}::uuid
            and revoked_at is null
            and expires_at > now()
            and (max_uses is null or use_count < max_uses)
        `;
        if (!updated) {
          throw new BadRequestException({
            code: "expired",
            message: "Invite is no longer valid.",
          });
        }
      }

      const assignedRole =
        ride.captainId === userId ? "Road Captain" : "Pack Member";

      await tx.$executeRaw`
        insert into public.ride_participants (
          ride_id,
          user_id,
          rsvp_status,
          formation_role,
          live_active
        )
        values (
          ${rideId}::uuid,
          ${userId}::uuid,
          'going',
          ${assignedRole},
          false
        )
        on conflict (ride_id, user_id) do update
        set rsvp_status = 'going',
            formation_role = excluded.formation_role,
            updated_at = now()
      `;

      return {
        ok: true,
        rideId: ride.id,
        title: ride.title,
        role: assignedRole,
      };
    });
  }
}
