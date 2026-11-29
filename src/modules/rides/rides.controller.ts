import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { Type } from "class-transformer";
import {
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from "class-validator";
import { RiderAuthService } from "../../rider-auth/service";
import { RiderReads } from "../../rider-auth/reads";
import { RiderDatabase } from "../../rider-auth/database";
import { RegisteredRiderGuard } from "../../rider-auth/registered-rider.guard";
import { InviteService } from "../../rider-auth/invite.service";
import { LiveGateway } from "../../live.gateway";
import { SupabaseService } from "../../supabase/supabase.service";
import { RidesService } from "./rides.service";

export class GeoPointDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  label?: string;
}

export class UpdateRideDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  title?: string;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  meetupLabel?: string;

  @IsOptional()
  @IsString()
  startTime?: string;

  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(200)
  maxRiders?: number;

}

export class JoinRideDto {
  @IsOptional()
  @IsString()
  @MaxLength(256)
  inviteCode?: string;
}

export class RsvpRideDto {
  @IsIn(["going", "maybe", "out"])
  status!: "going" | "maybe" | "out";
}

export class CreateRiderRideDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  routeSummary?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(160)
  meetupLabel!: string;

  @IsString()
  startTime!: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => GeoPointDto)
  startPoint?: GeoPointDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => GeoPointDto)
  destinationPoint?: GeoPointDto;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => GeoPointDto)
  waypoints?: GeoPointDto[];

  @IsInt()
  @Min(2)
  @Max(200)
  maxRiders!: number;

  @IsIn(["invite_only", "link"])
  privacy!: "invite_only" | "link";
}

export class UpdateParticipantRoleDto {
  @IsIn(["Pack Member", "Tail Sweep", "Road Captain", "Medic / Toolkit", "Reel Creator"])
  role!: "Pack Member" | "Tail Sweep" | "Road Captain" | "Medic / Toolkit" | "Reel Creator";
}

function haversineKm(a: GeoPointDto, b: GeoPointDto): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.max(1, Math.round(2 * 6371 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h))));
}

@Controller("rides")
export class RidesController {
  constructor(
    private readonly ridesService: RidesService,
    private readonly authService: RiderAuthService,
    private readonly reads: RiderReads,
    private readonly db: SupabaseService,
    private readonly riderDb: RiderDatabase,
    private readonly invites: InviteService,
    private readonly liveGateway: LiveGateway,
  ) {}

  @Get()
  async findAll(
    @Headers("authorization") auth: string,
    @Query("status") status = "upcoming",
  ) {
    if (!["upcoming", "past"].includes(status)) {
      throw new BadRequestException("status must be upcoming or past");
    }

    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    const statusFilter =
      status === "past"
        ? Prisma.sql`r.status = 'completed'`
        : Prisma.sql`r.status in ('upcoming', 'ongoing')`;

    const rows = await this.reads.list(
      userId,
      Prisma.sql`
        select
          r.id,
          r.title,
          r.route_summary as "routeSummary",
          r.distance_label as "distanceLabel",
          r.start_time as "startTime",
          coalesce(r.meetup_label, 'Meetup pinned') as "meetupLabel",
          r.status,
          r.visibility,
          r.max_riders as "maxRiders",
          r.share_token as "shareToken",
          coalesce(
            (
              select json_agg(
                json_build_object(
                  'id', p.id,
                  'name', coalesce(p.full_name, 'Rider'),
                  'avatarUrl', p.avatar_url
                )
                order by rp.updated_at asc
              )
              from public.ride_participants rp
              join public.profiles p on p.id = rp.user_id
              where rp.ride_id = r.id and rp.rsvp_status = 'going'
            ),
            '[]'::json
          ) as riders,
          (
            select count(*)::int
            from public.ride_participants rp2
            where rp2.ride_id = r.id and rp2.rsvp_status = 'going'
          ) as "totalRiders"
        from public.rides r
        where ${statusFilter}
        order by ${
          status === "past"
            ? Prisma.sql`r.start_time desc`
            : Prisma.sql`r.start_time asc`
        }, r.id
        limit 40
      `,
    );

    return rows;
  }

  @Get(":id")
  async findOne(
    @Headers("authorization") auth: string,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    const rideRows = await this.reads.list(
      userId,
      Prisma.sql`
        select
          r.id,
          r.title,
          r.route_summary as "routeSummary",
          r.distance_km::float8 as "distanceKm",
          r.distance_label as "distanceLabel",
          r.start_time as "startTime",
          coalesce(r.meetup_label, 'Meetup pinned') as "meetupLabel",
          r.status,
          r.visibility,
          r.max_riders as "maxRiders",
          r.share_token as "shareToken",
          r.captain_id as "captainId",
          r.waypoints,
          ST_Y(r.meetup_coords::geometry) as "meetupLat",
          ST_X(r.meetup_coords::geometry) as "meetupLng",
          ST_Y(r.destination_coords::geometry) as "destLat",
          ST_X(r.destination_coords::geometry) as "destLng"
        from public.rides r
        where r.id = ${id}::uuid
        limit 1
      `,
    );

    const ride = Array.isArray(rideRows)
      ? (rideRows[0] as Record<string, any> | undefined)
      : undefined;
    if (!ride) throw new NotFoundException("Ride not found");

    const participantRows = await this.reads.list(
      userId,
      Prisma.sql`
        select
          rp.user_id as id,
          coalesce(p.full_name, 'Rider') as name,
          p.avatar_url as "avatarUrl",
          rp.formation_role as role,
          rp.rsvp_status as "rsvpStatus"
        from public.ride_participants rp
        left join public.profiles p on p.id = rp.user_id
        where rp.ride_id = ${id}::uuid
        order by case when rp.formation_role = 'Road Captain' then 0 else 1 end, rp.updated_at asc
      `,
    );

    const riders = Array.isArray(participantRows) ? participantRows : [];
    const meRow = riders.find((r: any) => r.id === userId);
    const isCaptain =
      ride.captainId === userId || meRow?.role === "Road Captain";

    const routePolyline: { lat: number; lng: number }[] = [];
    if (ride.meetupLat != null && ride.meetupLng != null) {
      routePolyline.push({
        lat: Number(ride.meetupLat),
        lng: Number(ride.meetupLng),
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
    if (ride.destLat != null && ride.destLng != null) {
      routePolyline.push({
        lat: Number(ride.destLat),
        lng: Number(ride.destLng),
      });
    }

    const distanceKm = Number(ride.distanceKm || 120);
    const estDurationMin = Math.max(15, Math.round((distanceKm / 55) * 60));

    return {
      id: ride.id,
      title: ride.title,
      routeSummary: ride.routeSummary,
      distanceKm,
      distanceLabel: ride.distanceLabel || `${distanceKm} km`,
      estDurationMin,
      startTime: ride.startTime,
      meetupLabel: ride.meetupLabel,
      status: ride.status,
      visibility: ride.visibility,
      maxRiders: Number(ride.maxRiders || 20),
      shareToken: ride.shareToken,
      inviteUrl: `https://motosync-rider.vercel.app/rides?code=${ride.shareToken}`,
      isCaptain,
      myRsvpStatus: (meRow?.rsvpStatus as string | undefined) ?? null,
      routePolyline,
      riders,
    };
  }

  @Patch(":id")
  async update(
    @Headers("authorization") auth: string,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: UpdateRideDto,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    const { data: existing, error: fetchErr } = await this.db
      .getAdminClient()
      .from("rides")
      .select("id,captain_id")
      .eq("id", id)
      .maybeSingle();

    if (fetchErr) throw fetchErr;
    if (!existing) throw new NotFoundException("Ride not found");
    if (existing.captain_id !== userId) {
      throw new ForbiddenException("Only the road captain can edit this ride.");
    }

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (dto.title !== undefined) patch.title = dto.title.trim();
    if (dto.meetupLabel !== undefined) patch.meetup_label = dto.meetupLabel.trim();
    if (dto.maxRiders !== undefined) patch.max_riders = dto.maxRiders;
    if (dto.startTime !== undefined) {
      const ts = Date.parse(dto.startTime);
      if (!Number.isFinite(ts)) throw new BadRequestException("Invalid startTime");
      patch.start_time = new Date(ts).toISOString();
    }

    const { data, error } = await this.db
      .getAdminClient()
      .from("rides")
      .update(patch)
      .eq("id", id)
      .select("id,title,meetup_label,start_time,max_riders,status")
      .single();

    if (error) throw error;
    return data;
  }

  @Post(":id/end")
  async endRide(@Headers("authorization") auth: string, @Param("id", ParseUUIDPipe) id: string) {
    return this.finishRide(auth, id, "completed");
  }

  @Post(":id/cancel")
  async cancelRide(@Headers("authorization") auth: string, @Param("id", ParseUUIDPipe) id: string) {
    return this.finishRide(auth, id, "cancelled");
  }

  private async finishRide(auth: string, id: string, status: "completed" | "cancelled") {
    const session = await this.authService.identity(auth);
    await this.riderDb.$transaction(async (tx) => {
      const changed = await tx.$executeRaw`
        update public.rides set status = ${status}, updated_at = now()
        where id = ${id}::uuid and captain_id = ${session.accountId}::uuid
          and (status = 'ongoing' or (status = 'upcoming' and ${status} = 'cancelled'))
      `;
      if (!changed) throw new ConflictException("Ride transition is not allowed.");
      await tx.$executeRaw`
        update public.ride_participants set live_active = false, last_coords = null
        where ride_id = ${id}::uuid
      `;
    });
    await this.liveGateway.revokePackAccess(id);
    return { ok: true, id, status };
  }

  @Post(":id/start")
  async startRide(
    @Headers("authorization") auth: string,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    const { data: existing, error: fetchErr } = await this.db
      .getAdminClient()
      .from("rides")
      .select("id,captain_id,status")
      .eq("id", id)
      .maybeSingle();

    if (fetchErr) throw fetchErr;
    if (!existing) throw new NotFoundException("Ride not found");
    if (existing.captain_id !== userId) {
      throw new ForbiddenException("Only the road captain can start this ride.");
    }

    await this.riderDb.$transaction(async (tx) => {
    const transitioned = await tx.$executeRaw`
      update public.rides
      set status = 'ongoing', updated_at = now()
      where id = ${id}::uuid
        and captain_id = ${userId}::uuid
        and status = 'upcoming'
    `;
    if (!transitioned) {
      throw new ConflictException("Ride must be upcoming to start.");
    }

    await tx.$executeRaw`
      insert into public.ride_participants (
        ride_id,
        user_id,
        rsvp_status,
        formation_role,
        live_active,
        live_joined_at
      )
      values (
        ${id}::uuid,
        ${userId}::uuid,
        'going',
        'Road Captain',
        true,
        now()
      )
      on conflict (ride_id, user_id) do update
      set rsvp_status = 'going',
          formation_role = 'Road Captain',
          live_active = true,
          live_joined_at = now(),
          updated_at = now()
    `;

    });

    return { ok: true, id, status: "ongoing" };
  }

  @Post(":id/rsvp")
  async rsvp(
    @Headers("authorization") auth: string,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: RsvpRideDto,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    const rows = await this.reads.list(
      userId,
      Prisma.sql`select id,status,max_riders,captain_id from public.rides where id = ${id}::uuid limit 1`,
    );
    const ride = Array.isArray(rows)
      ? (rows[0] as { id: string; status: string; max_riders: number; captain_id: string } | undefined)
      : undefined;

    if (!ride) throw new NotFoundException("Ride not found");
    if (ride.status === "completed") {
      throw new BadRequestException("This ride has already ended.");
    }
    if (dto.status === "out" && ride.captain_id === userId) {
      throw new BadRequestException("The captain cannot leave their own ride.");
    }

    if (dto.status === "going") {
      await this.invites.joinRideAtomically({
        rideId: id,
        userId,
        requireInviteOrPublic: true,
      });
      return { ok: true, id, rsvpStatus: "going" };
    }

    const { error } = await this.db.getAdminClient().from("ride_participants").upsert(
      {
        ride_id: id,
        user_id: userId,
        rsvp_status: dto.status,
        formation_role: ride.captain_id === userId ? "Road Captain" : "Pack Member",
        live_active: false,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "ride_id,user_id" },
    );

    if (error) throw error;
    if (dto.status === "out" || dto.status === "maybe") {
      await this.liveGateway.revokePackAccess(id, userId);
    }
    return { ok: true, id, rsvpStatus: dto.status };
  }

  @UseGuards(RegisteredRiderGuard)
  @Post()
  async create(
    @Headers("authorization") auth: string,
    @Body() dto: CreateRiderRideDto,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    const parsedDate = Date.parse(dto.startTime);
    if (!Number.isFinite(parsedDate)) {
      throw new BadRequestException("Invalid startTime");
    }

    const startPoint = dto.startPoint;
    const destPoint = dto.destinationPoint;
    const distanceKm =
      startPoint && destPoint ? haversineKm(startPoint, destPoint) : 120;
    const routeSummary =
      dto.routeSummary?.trim() ||
      (startPoint?.label && destPoint?.label
        ? `${startPoint.label} → ${destPoint.label}`
        : dto.meetupLabel.trim());

    const visibility = dto.privacy === "invite_only" ? "group_only" : "public";
    const meetupCoords = startPoint
      ? `SRID=4326;POINT(${startPoint.lng} ${startPoint.lat})`
      : null;
    const destinationCoords = destPoint
      ? `SRID=4326;POINT(${destPoint.lng} ${destPoint.lat})`
      : null;

    const { data, error } = await this.db
      .getAdminClient()
      .from("rides")
      .insert({
        captain_id: userId,
        title: dto.title.trim(),
        route_summary: routeSummary,
        meetup_label: dto.meetupLabel.trim(),
        start_time: new Date(parsedDate).toISOString(),
        distance_km: distanceKm,
        distance_label: `${distanceKm} km`,
        meetup_coords: meetupCoords,
        destination_coords: destinationCoords,
        waypoints: Array.isArray(dto.waypoints) ? dto.waypoints : [],
        max_riders: dto.maxRiders,
        visibility,
        status: "upcoming",
      })
      .select("id,title,route_summary,distance_label,start_time,meetup_label,status,visibility,max_riders,share_token")
      .single();

    if (error) throw error;

    await this.db.getAdminClient().from("ride_participants").upsert(
      {
        ride_id: data.id,
        user_id: userId,
        rsvp_status: "going",
        formation_role: "Road Captain",
      },
      { onConflict: "ride_id,user_id" },
    );

    const invite = await this.invites.createInvite(data.id, userId);
    return {
      ride: {
        id: data.id,
        title: data.title,
        routeSummary: data.route_summary,
        distanceLabel: data.distance_label,
        startTime: data.start_time,
        meetupLabel: data.meetup_label,
        status: data.status,
        visibility: data.visibility,
        maxRiders: data.max_riders,
        shareToken: invite.secret,
      },
      code: invite.secret,
      shortCode: invite.shortCode,
      shareToken: invite.secret,
      expiresAt: invite.expiresAt,
      inviteUrl: `motosync://join/${invite.secret}`,
    };
  }

  @Post(":id/invite")
  async createInvite(
    @Headers("authorization") auth: string,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    const rows = await this.reads.list(
      userId,
      Prisma.sql`select id,title,captain_id from public.rides where id = ${id}::uuid limit 1`,
    );
    const ride = Array.isArray(rows)
      ? (rows[0] as { id: string; title: string; captain_id: string } | undefined)
      : undefined;
    if (!ride) throw new NotFoundException("Ride not found");
    if (ride.captain_id !== userId) {
      throw new ForbiddenException("Only the road captain can issue invites.");
    }

    const invite = await this.invites.createInvite(ride.id, userId);

    return {
      inviteId: invite.id,
      rideId: ride.id,
      title: ride.title,
      code: invite.secret,
      shortCode: invite.shortCode,
      shareToken: invite.secret,
      expiresAt: invite.expiresAt,
      inviteUrl: `motosync://join/${invite.secret}`,
    };
  }

  @Post(":id/invite/revoke")
  async revokeInvite(
    @Headers("authorization") auth: string,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    const { data: ride, error } = await this.db
      .getAdminClient()
      .from("rides")
      .select("id,captain_id")
      .eq("id", id)
      .maybeSingle();

    if (error) throw error;
    if (!ride) throw new NotFoundException("Ride not found");
    if (ride.captain_id !== userId) {
      throw new ForbiddenException("Only the road captain can revoke invites.");
    }

    return this.invites.revokeInvitesForRide(id);
  }

  @Post(":id/join")
  async join(
    @Headers("authorization") auth: string,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() body: JoinRideDto,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    this.invites.assertRateLimit(`redeem:${userId}`, 10, 60_000);

    let inviteId: string | null = null;
    if (body?.inviteCode) {
      const resolved = await this.invites.resolveInvite(body.inviteCode);
      if (resolved.rideId !== id) {
        throw new BadRequestException("Invite does not match this ride.");
      }
      inviteId = resolved.inviteId;
    }

    return this.invites.joinRideAtomically({
      rideId: id,
      userId,
      requireInviteOrPublic: true,
      inviteId,
    });
  }

  @Post(":id/live/join")
  async joinLive(
    @Headers("authorization") auth: string,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    const updated = await this.riderDb.$executeRaw`
      update public.ride_participants rp
      set live_active = true,
          live_joined_at = now(),
          updated_at = now()
      from public.rides r
      where rp.ride_id = r.id
        and rp.ride_id = ${id}::uuid
        and rp.user_id = ${userId}::uuid
        and rp.rsvp_status = 'going'
        and r.status = 'ongoing'
    `;
    if (!updated) {
      throw new ForbiddenException(
        "Join this ride with RSVP 'going' before entering live mode.",
      );
    }
    return { ok: true, rideId: id, liveActive: true };
  }

  @Post(":id/live/leave")
  async leaveLive(
    @Headers("authorization") auth: string,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    await this.riderDb.$executeRaw`
      update public.ride_participants
      set live_active = false, updated_at = now()
      where ride_id = ${id}::uuid and user_id = ${userId}::uuid
    `;
    await this.liveGateway.revokePackAccess(id, userId);
    return { ok: true, rideId: id, liveActive: false };
  }

  @Patch(":id/participants/:targetUserId/role")
  async updateParticipantRole(
    @Headers("authorization") auth: string,
    @Param("id", ParseUUIDPipe) id: string,
    @Param("targetUserId", ParseUUIDPipe) targetUserId: string,
    @Body() dto: UpdateParticipantRoleDto,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    return this.riderDb.$transaction(async (tx) => {
      const rideRows = await tx.$queryRaw<{ id: string; captainId: string }[]>`
        select id, captain_id as "captainId"
        from public.rides
        where id = ${id}::uuid
        for update
      `;
      const ride = rideRows[0];
      if (!ride) throw new NotFoundException("Ride not found");
      if (ride.captainId !== userId) {
        throw new ForbiddenException(
          "Only the road captain can change participant roles.",
        );
      }

      const targetRows = await tx.$queryRaw<{ userId: string }[]>`
        select user_id as "userId"
        from public.ride_participants
        where ride_id = ${id}::uuid and user_id = ${targetUserId}::uuid
        limit 1
      `;
      if (!targetRows.length) {
        throw new NotFoundException("Participant not found on this ride");
      }

      if (dto.role === "Road Captain" && targetUserId !== userId) {
        await tx.$executeRaw`
          update public.rides
          set captain_id = ${targetUserId}::uuid, updated_at = now()
          where id = ${id}::uuid
        `;
        await tx.$executeRaw`
          update public.ride_participants
          set formation_role = 'Pack Member', updated_at = now()
          where ride_id = ${id}::uuid and user_id = ${userId}::uuid
        `;
      }

      await tx.$executeRaw`
        update public.ride_participants
        set formation_role = ${dto.role}, updated_at = now()
        where ride_id = ${id}::uuid and user_id = ${targetUserId}::uuid
      `;

      return {
        ride_id: id,
        user_id: targetUserId,
        formation_role: dto.role,
      };
    });
  }
}
