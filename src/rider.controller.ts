import {
  Body,
  Controller,
  Get,
  Post,
  Headers,
  Param,
  Query,
  ParseUUIDPipe,
  UnauthorizedException,
  ForbiddenException,
  BadRequestException,
  ServiceUnavailableException,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { RiderAuthService } from "./rider-auth/service";
import { RiderReads } from "./rider-auth/reads";
import { SupabaseService } from "./supabase/supabase.service";
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from "class-validator";

export class RiderActionDto {
  @IsIn(["join_club", "leave_club", "join_ride", "leave_ride", "message"])
  operation: string;
  @IsUUID() target_id: string;
  @IsOptional() @IsString() @MaxLength(2000) message?: string;
}

@Controller("rider")
export class RiderController {
  constructor(
    private readonly authService: RiderAuthService,
    private readonly reads: RiderReads,
    private readonly db: SupabaseService,
  ) {}
  private async session(auth: string) {
    const { accountId: id } = await this.authService.identity(auth);
    const profile = await this.db
      .getAdminClient()
      .from("profiles")
      .select("id,full_name,city,country,is_rider,status")
      .eq("id", id)
      .maybeSingle();
    if (profile.error) throw profile.error;
    if (!profile.data?.is_rider || profile.data.status !== "active")
      throw new ForbiddenException("An active rider account is required");
    return { profile: profile.data, id };
  }
  private async feature(key: string) {
    const { data, error } = await this.db
      .getClient()
      .from("app_feature_flags")
      .select("service_status,maintenance_message")
      .eq("key", key)
      .maybeSingle();
    if (error)
      throw new ServiceUnavailableException(
        "Feature availability is unavailable",
      );
    if (data?.service_status === "maintenance")
      throw new ServiceUnavailableException(
        data.maintenance_message || "This feature is under maintenance",
      );
    if (data?.service_status === "disabled")
      throw new NotFoundException("This feature is disabled");
  }
  @Get("me") async me(@Headers("authorization") auth: string) {
    return (await this.session(auth)).profile;
  }
  @Get("feed/:kind") async feed(
    @Headers("authorization") auth: string,
    @Param("kind") kind: string,
    @Query("page") page = "1",
  ) {
    const { id } = await this.session(auth);
    const n = Number(page);
    if (!Number.isInteger(n) || n < 1 || n > 100000)
      throw new BadRequestException("Invalid page");
    const feeds = {
      rides: Prisma.sql`select id,title,route_summary,start_time,meetup_label,distance_km,status,visibility,max_riders,club_id from public.rides order by start_time desc,id`,
      clubs: Prisma.sql`select id,name,description,city,privacy,member_count from public.clubs order by name,id`,
      memberships: Prisma.sql`select m.club_id,m.role,json_build_object('id',c.id,'name',c.name,'city',c.city) as clubs from public.club_members m left join public.clubs c on c.id=m.club_id where m.user_id=${id}::uuid order by m.joined_at desc,m.club_id`,
      "my-rides": Prisma.sql`select m.ride_id,m.rsvp_status,m.formation_role,json_build_object('id',r.id,'title',r.title,'start_time',r.start_time,'meetup_label',r.meetup_label,'status',r.status) as rides from public.ride_participants m left join public.rides r on r.id=m.ride_id where m.user_id=${id}::uuid and m.rsvp_status<>'out' order by m.updated_at desc,m.ride_id`,
      expenses: Prisma.sql`select e.id,e.title,e.amount,e.currency,e.per_rider_share,e.split_count,e.created_at,json_build_object('title',r.title) as rides from public.ride_expenses e left join public.rides r on r.id=e.ride_id order by e.created_at desc,e.id`,
      announcements: Prisma.sql`select id,title,body,publish_at from public.platform_announcements order by publish_at desc,id`,
    };
    if (!Object.prototype.hasOwnProperty.call(feeds, kind))
      throw new NotFoundException("Unknown rider feed");
    const flag = {
      rides: "rides",
      clubs: "clubs",
      memberships: "clubs",
      "my-rides": "rides",
      expenses: "splits",
    }[kind];
    if (flag) await this.feature(flag);
    return this.reads.list(
      id,
      Prisma.sql`${feeds[kind]} limit 25 offset ${(n - 1) * 25}`,
    );
  }
  @Get("clubs/:id/messages") async messages(
    @Headers("authorization") auth: string,
    @Param("id", ParseUUIDPipe) id: string,
    @Query("page") page = "1",
  ) {
    const session = await this.session(auth);
    await this.feature("chat");
    const n = Number(page);
    if (!Number.isInteger(n) || n < 1 || n > 100000)
      throw new BadRequestException("Invalid page");
    return this.reads.list(
      session.id,
      Prisma.sql`select id,message_text,created_at,sender_id from public.chat_messages where club_id=${id}::uuid and ride_id is null order by created_at desc,id limit 25 offset ${(n - 1) * 25}`,
    );
  }
  @Post("actions") async action(
    @Headers("authorization") auth: string,
    @Body() body: RiderActionDto,
  ) {
    const { id } = await this.session(auth);
    await this.feature(
      body.operation === "message"
        ? "chat"
        : body.operation.endsWith("club")
          ? "clubs"
          : "rides",
    );
    if (body.operation === "message" && !body.message?.trim())
      throw new BadRequestException("Enter a message");
    const result = await this.db.getAdminClient().rpc("rider_operate", {
      operation: body.operation,
      target_id: body.target_id,
      message_body: body.message?.trim() || null,
      actor_id: id,
    });
    if (result.error) {
      if (result.error.code === "P0001")
        throw new BadRequestException(result.error.message);
      throw result.error;
    }
    return result.data;
  }
}
