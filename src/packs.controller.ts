import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  NotFoundException,
  Param,
  Post,
  Query,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { IsIn, IsNumber, IsOptional, IsString, IsUUID, MinLength } from "class-validator";
import { RiderAuthService } from "./rider-auth/service";
import { RiderReads } from "./rider-auth/reads";
import { SupabaseService } from "./supabase/supabase.service";
import { LiveGateway, type HazardType } from "./live.gateway";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class JoinPackCodeDto {
  @IsString()
  @MinLength(4)
  code!: string;
}

export class CreateHazardDto {
  @IsUUID()
  rideId!: string;

  @IsIn(["pothole", "police", "accident", "fuel"])
  type!: HazardType;

  @IsOptional()
  @IsNumber()
  lat?: number;

  @IsOptional()
  @IsNumber()
  lng?: number;
}

@Controller()
export class PacksController {
  constructor(
    private readonly authService: RiderAuthService,
    private readonly reads: RiderReads,
    private readonly db: SupabaseService,
    private readonly liveGateway: LiveGateway,
  ) {}

  private extractInviteCode(raw: string): string {
    const trimmed = raw.trim();
    if (trimmed.includes("code=")) {
      return trimmed.split("code=").pop()?.split("&")[0]?.trim() || trimmed;
    }
    if (trimmed.includes("/join/")) {
      return trimmed.split("/join/").pop()?.split(/[?#]/)[0]?.trim() || trimmed;
    }
    return trimmed;
  }

  private async resolveInviteRide(userId: string, rawCode: string) {
    const extracted = this.extractInviteCode(rawCode);
    const shortCode = extracted.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const isUuid = UUID_RE.test(extracted);
    const isShort = shortCode.length === 6;

    if (!isUuid && !isShort) {
      throw new BadRequestException({
        code: "invalid",
        message: "Enter a valid 6-character invite code.",
      });
    }

    const admin = this.db.getAdminClient();
    let ride: any = null;

    if (isUuid) {
      const { data, error } = await admin
        .from("rides")
        .select("id,title,status,max_riders,start_time,meetup_label,captain_id")
        .or(`id.eq.${extracted},share_token.eq.${extracted}`)
        .maybeSingle();
      if (error) throw error;
      ride = data;
    } else {
      const rows = await this.reads.list(
        userId,
        Prisma.sql`
          select
            r.id,
            r.title,
            r.status,
            r.max_riders,
            r.start_time,
            r.meetup_label,
            r.captain_id
          from public.rides r
          where upper(left(replace(r.id::text, '-', ''), 6)) = ${shortCode}
             or upper(left(coalesce(r.share_token::text, ''), 6)) = ${shortCode}
          order by r.start_time desc
          limit 1
        `,
      );
      ride = Array.isArray(rows) ? rows[0] : null;
    }

    if (!ride) {
      throw new NotFoundException({
        code: "invalid",
        message: "No ride matched that invite code.",
      });
    }

    if (ride.status === "completed" || ride.status === "cancelled") {
      throw new BadRequestException({
        code: "expired",
        message: "This ride invite has expired.",
      });
    }

    const [{ count, error: countErr }, { data: existingParticipant }] =
      await Promise.all([
        admin
          .from("ride_participants")
          .select("user_id", { count: "exact", head: true })
          .eq("ride_id", ride.id)
          .eq("rsvp_status", "going"),
        admin
          .from("ride_participants")
          .select("rsvp_status")
          .eq("ride_id", ride.id)
          .eq("user_id", userId)
          .maybeSingle(),
      ]);

    if (countErr) throw countErr;

    const riderCount = count ?? 0;
    const maxRiders = Number(ride.max_riders || 20);
    const alreadyJoined =
      ride.captain_id === userId || existingParticipant?.rsvp_status === "going";

    if (alreadyJoined) {
      throw new ConflictException({
        code: "already_joined",
        message: "You are already in this pack.",
        rideId: ride.id,
      });
    }

    if (riderCount >= maxRiders) {
      throw new BadRequestException({
        code: "pack_full",
        message: "This pack is already full.",
      });
    }

    return {
      rideId: ride.id as string,
      title: ride.title as string,
      status: ride.status as string,
      startTime: ride.start_time as string,
      meetupLabel: (ride.meetup_label as string | null) ?? "Meetup TBD",
      riderCount,
      maxRiders,
      inviteCode: String(ride.id).replace(/-/g, "").slice(0, 6).toUpperCase(),
    };
  }

  @Get("packs/preview")
  async previewByCode(
    @Headers("authorization") auth: string,
    @Query("code") code = "",
  ) {
    const session = await this.authService.identity(auth);
    return this.resolveInviteRide(session.accountId, code);
  }

  @Get("packs/:id")
  async getPack(
    @Headers("authorization") auth: string,
    @Param("id") idParam: string,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    if (idParam !== "active" && !UUID_RE.test(idParam)) {
      throw new BadRequestException("Invalid pack identifier");
    }

    const rideRows = await this.reads.list(
      userId,
      idParam === "active"
        ? Prisma.sql`
            select
              r.id,
              r.title,
              r.status,
              r.meetup_label,
              r.captain_id,
              r.waypoints,
              ST_Y(r.meetup_coords::geometry) as meetup_lat,
              ST_X(r.meetup_coords::geometry) as meetup_lng,
              ST_Y(r.destination_coords::geometry) as dest_lat,
              ST_X(r.destination_coords::geometry) as dest_lng
            from public.rides r
            left join public.ride_participants rp
              on rp.ride_id = r.id and rp.user_id = ${userId}::uuid
            where (r.captain_id = ${userId}::uuid or rp.rsvp_status = 'going')
              and r.status in ('ongoing', 'upcoming')
            order by case when r.status = 'ongoing' then 0 else 1 end, r.start_time asc, r.id
            limit 1
          `
        : Prisma.sql`
            select
              r.id,
              r.title,
              r.status,
              r.meetup_label,
              r.captain_id,
              r.waypoints,
              ST_Y(r.meetup_coords::geometry) as meetup_lat,
              ST_X(r.meetup_coords::geometry) as meetup_lng,
              ST_Y(r.destination_coords::geometry) as dest_lat,
              ST_X(r.destination_coords::geometry) as dest_lng
            from public.rides r
            where r.id = ${idParam}::uuid
            limit 1
          `,
    );

    const ride = Array.isArray(rideRows)
      ? (rideRows[0] as Record<string, any> | undefined)
      : undefined;

    if (!ride) {
      if (idParam === "active") return { pack: null };
      throw new NotFoundException("Pack not found");
    }

    const [participantRows, hazardRows] = await Promise.all([
      this.reads.list(
        userId,
        Prisma.sql`
          select
            rp.user_id as id,
            coalesce(p.full_name, 'Rider') as name,
            p.avatar_url,
            p.primary_bike,
            rp.formation_role as role,
            rp.current_speed_kmh as speed_kmh,
            rp.updated_at as last_seen_at,
            ST_Y(rp.last_coords::geometry) as lat,
            ST_X(rp.last_coords::geometry) as lng
          from public.ride_participants rp
          left join public.profiles p on p.id = rp.user_id
          where rp.ride_id = ${ride.id}::uuid and rp.rsvp_status = 'going'
          order by case when rp.formation_role = 'Road Captain' then 0 else 1 end, rp.updated_at desc
        `,
      ),
      this.reads.list(
        userId,
        Prisma.sql`
          select
            hp.id,
            hp.ride_id,
            coalesce(pr.full_name, 'Rider') as reporter_name,
            hp.created_at
          from public.ride_pings hp
          left join public.profiles pr on pr.id = hp.user_id
          where hp.ride_id = ${ride.id}::uuid and hp.ping_type = 'HAZARD'
          order by hp.created_at desc
          limit 10
        `,
      ),
    ]);

    const liveMap = new Map(
      this.liveGateway.getLiveRiders(ride.id).map((r) => [r.id, r]),
    );

    const riders = (Array.isArray(participantRows) ? participantRows : []).map(
      (row: Record<string, any>) => {
        const live = liveMap.get(row.id);
        return {
          id: row.id as string,
          name: (live?.name || row.name || "Rider") as string,
          avatarUrl: (row.avatar_url as string | null) ?? null,
          bike: (row.primary_bike as string | null) ?? null,
          role: (row.role as string) || "Pack Member",
          isCaptain:
            row.id === ride.captain_id || row.role === "Road Captain",
          lat: live?.lat ?? (row.lat != null ? Number(row.lat) : null),
          lng: live?.lng ?? (row.lng != null ? Number(row.lng) : null),
          heading: live?.heading ?? 0,
          speedKmh: live?.speedKmh ?? Number(row.speed_kmh ?? 0),
          battery: live?.battery ?? null,
          lastSeenAt:
            live?.lastSeenAt ??
            (row.last_seen_at
              ? new Date(row.last_seen_at).toISOString()
              : new Date().toISOString()),
        };
      },
    );

    const routePolyline: { lat: number; lng: number }[] = [];
    if (ride.meetup_lat != null && ride.meetup_lng != null) {
      routePolyline.push({
        lat: Number(ride.meetup_lat),
        lng: Number(ride.meetup_lng),
      });
    }
    if (Array.isArray(ride.waypoints)) {
      for (const wp of ride.waypoints) {
        if (
          wp &&
          typeof wp === "object" &&
          Number.isFinite(Number(wp.lat)) &&
          Number.isFinite(Number(wp.lng))
        ) {
          routePolyline.push({ lat: Number(wp.lat), lng: Number(wp.lng) });
        }
      }
    }
    if (ride.dest_lat != null && ride.dest_lng != null) {
      routePolyline.push({
        lat: Number(ride.dest_lat),
        lng: Number(ride.dest_lng),
      });
    }

    const isCaptain =
      ride.captain_id === userId ||
      riders.some((r) => r.id === userId && r.isCaptain);

    const hazards = (Array.isArray(hazardRows) ? hazardRows : []).map(
      (h: Record<string, any>) => ({
        id: h.id as string,
        rideId: h.ride_id as string,
        type: "pothole" as HazardType,
        lat: null as number | null,
        lng: null as number | null,
        reporterName: (h.reporter_name as string) || "Rider",
        createdAt: h.created_at
          ? new Date(h.created_at).toISOString()
          : new Date().toISOString(),
      }),
    );

    return {
      pack: {
        id: ride.id as string,
        title: ride.title as string,
        status: ride.status as string,
        meetupLabel: (ride.meetup_label as string | null) ?? "Meetup pinned",
        isCaptain,
        routePolyline,
        riders,
        hazards,
      },
    };
  }

  @Post("hazards")
  async createHazard(
    @Headers("authorization") auth: string,
    @Body() body: CreateHazardDto,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    const access = await this.reads.list(
      userId,
      Prisma.sql`select id from public.rides where id = ${body.rideId}::uuid limit 1`,
    );
    if (!Array.isArray(access) || !access.length) {
      throw new NotFoundException("Ride not found");
    }

    const { data, error } = await this.db
      .getAdminClient()
      .from("ride_pings")
      .insert({
        ride_id: body.rideId,
        user_id: userId,
        ping_type: "HAZARD",
      })
      .select("id,ride_id,created_at")
      .single();

    if (error) throw error;

    const hazard = {
      id: data.id as string,
      rideId: data.ride_id as string,
      type: body.type,
      lat: body.lat ?? null,
      lng: body.lng ?? null,
      reporterName: session.account?.name || "Rider",
      createdAt: data.created_at as string,
    };

    this.liveGateway.broadcastHazard(body.rideId, hazard);
    return hazard;
  }

  @Post("packs/join")
  async joinByCode(
    @Headers("authorization") auth: string,
    @Body() body: JoinPackCodeDto,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const summary = await this.resolveInviteRide(userId, body.code);

    const { error: upsertErr } = await this.db
      .getAdminClient()
      .from("ride_participants")
      .upsert(
        {
          ride_id: summary.rideId,
          user_id: userId,
          rsvp_status: "going",
          formation_role: "Pack Member",
        },
        { onConflict: "ride_id,user_id" },
      );

    if (upsertErr) throw upsertErr;

    return {
      ok: true,
      rideId: summary.rideId,
      title: summary.title,
    };
  }
}
