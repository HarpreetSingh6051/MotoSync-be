import { Body, Controller, ForbiddenException, Get, Headers, Param, ParseUUIDPipe, Post, ConflictException } from "@nestjs/common";
import { IsUUID, IsOptional, IsNumber, Min, Max } from "class-validator";
import { RiderAuthService } from "./rider-auth/service";
import { RiderDatabase } from "./rider-auth/database";

class RaiseSosDto {
  @IsUUID() id!: string;
  @IsUUID() rideId!: string;
  @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) lng?: number;
}

@Controller("sos")
export class SosController {
  constructor(private readonly auth: RiderAuthService, private readonly db: RiderDatabase) {}

  @Get()
  async list(@Headers("authorization") token: string) {
    const session = await this.auth.identity(token);
    return this.db.$queryRaw`
      select s.id, s.ride_id as "rideId", s.rider_id as "riderId",
        p.full_name as "riderName", s.latitude as lat, s.longitude as lng,
        s.created_at as "createdAt",
        (r.captain_id=${session.accountId}::uuid or s.rider_id=${session.accountId}::uuid or exists(select 1 from public.ride_participants sweep where sweep.ride_id=r.id and sweep.user_id=${session.accountId}::uuid and sweep.rsvp_status='going' and sweep.formation_role='Tail Sweep')) as "canResolve",
        exists(select 1 from public.sos_responders a where a.incident_id=s.id and a.rider_id=${session.accountId}::uuid) as acknowledged
      from public.sos_incidents s
      join public.rides r on r.id=s.ride_id
      join public.profiles p on p.id=s.rider_id
      where s.resolved_at is null and (
        r.captain_id=${session.accountId}::uuid or s.rider_id=${session.accountId}::uuid or exists(
          select 1 from public.ride_participants rp where rp.ride_id=r.id
          and rp.user_id=${session.accountId}::uuid and rp.rsvp_status='going'
        ))
      order by s.created_at, s.id
    `;
  }

  @Post()
  async raise(@Headers("authorization") token: string, @Body() dto: RaiseSosDto) {
    const session = await this.auth.identity(token);
    if ((dto.lat == null) !== (dto.lng == null)) throw new ConflictException("Both coordinates are required.");
    return this.db.$transaction(async tx => {
      const rides = await tx.$queryRaw<{id: string}[]>`
        select r.id from public.rides r where r.id=${dto.rideId}::uuid and r.status='ongoing'
        and exists(select 1 from public.ride_participants rp where rp.ride_id=r.id
          and rp.user_id=${session.accountId}::uuid and rp.rsvp_status='going' and rp.live_active)
        for update
      `;
      if (!rides.length) throw new ForbiddenException("Join the active ride before raising SOS.");
      const replay = await tx.$queryRaw<{id: string, rider_id: string, ride_id: string}[]>`
        select id, rider_id, ride_id from public.sos_incidents where id=${dto.id}::uuid
      `;
      if (replay.length) {
        if (replay[0].rider_id !== session.accountId || replay[0].ride_id !== dto.rideId)
          throw new ConflictException("Operation ID already used.");
        return { id: replay[0].id, received: true };
      }
      const existing = await tx.$queryRaw<{id: string}[]>`
        select id from public.sos_incidents where ride_id=${dto.rideId}::uuid
        and rider_id=${session.accountId}::uuid and resolved_at is null
      `;
      if (existing.length) return { id: existing[0].id, received: true };
      await tx.$executeRaw`
        insert into public.sos_incidents(id,ride_id,rider_id,latitude,longitude)
        values(${dto.id}::uuid,${dto.rideId}::uuid,${session.accountId}::uuid,${dto.lat ?? null},${dto.lng ?? null})
      `;
      return { id: dto.id, received: true };
    });
  }

  @Post(":id/acknowledge")
  async acknowledge(@Headers("authorization") token: string, @Param("id", ParseUUIDPipe) id: string) {
    return this.respond(token, id, false);
  }

  @Post(":id/resolve")
  async resolve(@Headers("authorization") token: string, @Param("id", ParseUUIDPipe) id: string) {
    return this.respond(token, id, true);
  }

  private async respond(token: string, id: string, resolving: boolean) {
    const session = await this.auth.identity(token);
    return this.db.$transaction(async tx => {
      const rows = await tx.$queryRaw<{rider_id: string, captain_id: string, role: string, member: boolean}[]>`
        select s.rider_id,r.captain_id,rp.formation_role as role,
          coalesce(rp.rsvp_status='going',false) as member
        from public.sos_incidents s join public.rides r on r.id=s.ride_id
        left join public.ride_participants rp on rp.ride_id=r.id and rp.user_id=${session.accountId}::uuid
        where s.id=${id}::uuid for update of s
      `;
      const row = rows[0];
      const captain = row?.captain_id === session.accountId;
      const raiser = row?.rider_id === session.accountId;
      if (!row || (!captain && !raiser && !row.member)) throw new ForbiddenException("Incident unavailable.");
      if (resolving) {
        if (!captain && !raiser && !(row.member && row.role === "Tail Sweep"))
          throw new ForbiddenException("Only the rider, Captain or Sweep can resolve SOS.");
        await tx.$executeRaw`update public.sos_incidents set resolved_at=now(),resolved_by=${session.accountId}::uuid where id=${id}::uuid and resolved_at is null`;
      } else {
        await tx.$executeRaw`insert into public.sos_responders(incident_id,rider_id) values(${id}::uuid,${session.accountId}::uuid) on conflict do nothing`;
      }
      return { ok: true };
    });
  }
}

