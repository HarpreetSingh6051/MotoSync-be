import { Controller, Get, Headers } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { RiderAuthService } from "./rider-auth/service";
import { RiderReads } from "./rider-auth/reads";
import { SupabaseService } from "./supabase/supabase.service";

export interface HomeDashboardResponse {
  profile: {
    id: string;
    name: string;
    avatarUrl: string | null;
    primaryBike: string | null;
    isGuest: boolean;
  };
  nextRide: {
    id: string;
    title: string;
    startTime: string;
    meetupLabel: string;
    routeSummary: string;
    distanceLabel: string;
    status: string;
    riders: { id: string; name: string; avatarUrl: string | null }[];
    totalRiders: number;
  } | null;
  activePack: {
    rideId: string | null;
    rideTitle: string | null;
    liveRiderCount: number;
  };
  hazards: {
    id: string;
    rideId: string;
    rideTitle: string;
    reporterName: string;
    createdAt: string;
  }[];
  pendingSettlements: {
    count: number;
    totalAmount: number;
    currency: string;
  };
}

@Controller("home")
export class HomeController {
  constructor(
    private readonly authService: RiderAuthService,
    private readonly reads: RiderReads,
    private readonly db: SupabaseService,
  ) {}

  @Get()
  async summary(
    @Headers("authorization") auth: string,
  ): Promise<HomeDashboardResponse> {
    const session = await this.authService.identity(auth);
    const id = session.accountId;

    const [profileRes, rows] = await Promise.all([
      this.db
        .getAdminClient()
        .from("profiles")
        .select("id,full_name,avatar_url,primary_bike")
        .eq("id", id)
        .maybeSingle(),
      this.reads.list(
        id,
        Prisma.sql`
          with my_next_ride as (
            select r.id, r.title, r.start_time, r.meetup_label, r.route_summary, r.status, r.distance_label
            from public.rides r
            left join public.ride_participants rp
              on rp.ride_id = r.id and rp.user_id = ${id}::uuid
            where (r.captain_id = ${id}::uuid or rp.rsvp_status = 'going')
              and r.status in ('ongoing', 'upcoming')
            order by case when r.status = 'ongoing' then 0 else 1 end, r.start_time asc, r.id
            limit 1
          ),
          next_ride_riders as (
            select
              nr.id as ride_id,
              coalesce(
                json_agg(
                  json_build_object(
                    'id', p.id,
                    'name', p.full_name,
                    'avatarUrl', p.avatar_url
                  )
                  order by rp.updated_at asc
                ) filter (where p.id is not null),
                '[]'::json
              ) as riders,
              count(rp.user_id)::int as total_riders
            from my_next_ride nr
            left join public.ride_participants rp
              on rp.ride_id = nr.id and rp.rsvp_status = 'going'
            left join public.profiles p on p.id = rp.user_id
            group by nr.id
          ),
          active_pack as (
            select
              r.id as ride_id,
              r.title as ride_title,
              (
                select count(*)::int
                from public.ride_participants rp2
                where rp2.ride_id = r.id and rp2.rsvp_status = 'going'
              ) as live_rider_count
            from public.rides r
            left join public.ride_participants rp
              on rp.ride_id = r.id and rp.user_id = ${id}::uuid
            where r.status = 'ongoing'
              and (r.captain_id = ${id}::uuid or rp.rsvp_status = 'going')
            order by r.start_time asc, r.id
            limit 1
          ),
          recent_hazards as (
            select
              p.id,
              p.ride_id,
              r.title as ride_title,
              coalesce(pr.full_name, 'Rider') as reporter_name,
              p.created_at
            from public.ride_pings p
            join public.rides r on r.id = p.ride_id
            left join public.profiles pr on pr.id = p.user_id
            where p.ping_type = 'HAZARD'
            order by p.created_at desc, p.id
            limit 5
          ),
          pending_settlements as (
            select
              count(e.id)::int as count,
              coalesce(sum(e.per_rider_share), 0)::float8 as total_amount,
              coalesce(max(e.currency), 'INR') as currency
            from public.ride_expenses e
            join public.ride_participants rp
              on rp.ride_id = e.ride_id and rp.user_id = ${id}::uuid and rp.rsvp_status = 'going'
            where coalesce(e.paid_by_user_id, '00000000-0000-0000-0000-000000000000'::uuid) <> ${id}::uuid
          )
          select
            (
              select json_build_object(
                'id', nr.id,
                'title', nr.title,
                'startTime', nr.start_time,
                'meetupLabel', coalesce(nr.meetup_label, 'Meetup pinned in chat'),
                'routeSummary', nr.route_summary,
                'distanceLabel', nr.distance_label,
                'status', nr.status,
                'riders', coalesce((select nrr.riders from next_ride_riders nrr), '[]'::json),
                'totalRiders', coalesce((select nrr.total_riders from next_ride_riders nrr), 0)
              )
              from my_next_ride nr
            ) as next_ride,
            (
              select json_build_object(
                'rideId', ap.ride_id,
                'rideTitle', ap.ride_title,
                'liveRiderCount', ap.live_rider_count
              )
              from active_pack ap
            ) as active_pack,
            coalesce(
              (
                select json_agg(
                  json_build_object(
                    'id', h.id,
                    'rideId', h.ride_id,
                    'rideTitle', h.ride_title,
                    'reporterName', h.reporter_name,
                    'createdAt', h.created_at
                  )
                  order by h.created_at desc
                )
                from recent_hazards h
              ),
              '[]'::json
            ) as hazards,
            (
              select json_build_object(
                'count', ps.count,
                'totalAmount', ps.total_amount,
                'currency', ps.currency
              )
              from pending_settlements ps
            ) as pending_settlements
        `,
      ),
    ]);

    if (profileRes.error) throw profileRes.error;

    const row =
      Array.isArray(rows) && rows[0] ? (rows[0] as Record<string, any>) : {};
    const profile = profileRes.data;

    return {
      profile: {
        id,
        name: profile?.full_name || session.account?.name || "Rider",
        avatarUrl: profile?.avatar_url || null,
        primaryBike: profile?.primary_bike || null,
        isGuest: Boolean(session.account?.isGuest),
      },
      nextRide: row.next_ride ?? null,
      activePack: row.active_pack ?? {
        rideId: null,
        rideTitle: null,
        liveRiderCount: 0,
      },
      hazards: Array.isArray(row.hazards) ? row.hazards : [],
      pendingSettlements: row.pending_settlements ?? {
        count: 0,
        totalAmount: 0,
        currency: "INR",
      },
    };
  }
}
