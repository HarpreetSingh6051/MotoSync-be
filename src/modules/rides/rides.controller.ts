import {
  BadRequestException,
  Body,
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

  @IsOptional()
  @IsIn(["upcoming", "completed"])
  status?: "upcoming" | "completed";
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
    if (dto.status !== undefined) patch.status = dto.status;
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

    const { error: updateErr } = await this.db
      .getAdminClient()
      .from("rides")
      .update({ status: "ongoing", updated_at: new Date().toISOString() })
      .eq("id", id);

    if (updateErr) throw updateErr;

    await this.db.getAdminClient().from("ride_participants").upsert(
      {
        ride_id: id,
        user_id: userId,
        rsvp_status: "going",
        formation_role: "Road Captain",
      },
      { onConflict: "ride_id,user_id" },
    );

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
      const { count, error: countErr } = await this.db
        .getAdminClient()
        .from("ride_participants")
        .select("user_id", { count: "exact", head: true })
        .eq("ride_id", id)
        .eq("rsvp_status", "going");
      if (countErr) throw countErr;
      if ((count ?? 0) >= Number(ride.max_riders || 20)) {
        throw new BadRequestException("This ride is full.");
      }
    }

    const { error } = await this.db.getAdminClient().from("ride_participants").upsert(
      {
        ride_id: id,
        user_id: userId,
        rsvp_status: dto.status,
        formation_role: ride.captain_id === userId ? "Road Captain" : "Pack Member",
        updated_at: new Date().toISOString(),
      },
      { onConflict: "ride_id,user_id" },
    );

    if (error) throw error;
    return { ok: true, id, rsvpStatus: dto.status };
  }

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

    const shareToken = data.share_token as string;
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
        shareToken,
      },
      code: shareToken,
      shareToken,
      inviteUrl: `https://motosync-rider.vercel.app/rides?code=${shareToken}`,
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
      Prisma.sql`select id,title,share_token from public.rides where id = ${id}::uuid limit 1`,
    );
    const ride = Array.isArray(rows)
      ? (rows[0] as { id: string; title: string; share_token: string } | undefined)
      : undefined;
    if (!ride) throw new NotFoundException("Ride not found");

    return {
      rideId: ride.id,
      title: ride.title,
      code: ride.share_token,
      shareToken: ride.share_token,
      inviteUrl: `https://motosync-rider.vercel.app/rides?code=${ride.share_token}`,
    };
  }

  @Post(":id/join")
  join(
    @Param("id") id: string,
    @Body() body: { userId: string; role?: string },
  ) {
    return this.ridesService.join(id, body.userId, body.role);
  }
}
