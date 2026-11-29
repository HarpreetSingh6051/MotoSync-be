import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Patch,
  Post,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { IsOptional, IsString, MaxLength } from "class-validator";
import { RiderAuthService } from "../../rider-auth/service";
import { RiderReads } from "../../rider-auth/reads";
import { SupabaseService } from "../../supabase/supabase.service";

export type NotificationKind =
  | "ride_reminder"
  | "rider_joined"
  | "hazard_nearby"
  | "settlement_request"
  | "sos";

export interface RiderNotificationItem {
  id: string;
  type: NotificationKind;
  title: string;
  body: string;
  read: boolean;
  createdAt: string;
  rideId?: string | null;
}

class RegisterPushTokenDto {
  @IsString()
  @MaxLength(256)
  token!: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  platform?: string;
}

export async function dispatchExpoPush(
  tokens: string[],
  title: string,
  body: string,
  data?: Record<string, unknown>,
) {
  const valid = tokens.filter(
    (t) => t.startsWith("ExponentPushToken[") || t.startsWith("ExpoPushToken["),
  );
  if (!valid.length) return { sent: 0 };

  try {
    const res = await fetch("https://exp.host/--/api/v2/push/send", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        valid.map((to) => ({
          to,
          sound: "default",
          title,
          body,
          data: data ?? {},
        })),
      ),
    });
    return { sent: res.ok ? valid.length : 0 };
  } catch {
    return { sent: 0 };
  }
}

@Controller()
export class NotificationsController {
  private readonly pushTokens = new Map<string, string>();
  private readonly readIds = new Map<string, Set<string>>();

  constructor(
    private readonly authService: RiderAuthService,
    private readonly reads: RiderReads,
    private readonly db: SupabaseService,
  ) {}

  @Post("notifications/token")
  async registerToken(
    @Headers("authorization") auth: string,
    @Body() dto: RegisterPushTokenDto,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const token = dto.token.trim();
    this.pushTokens.set(userId, token);

    await this.db
      .getAdminClient()
      .auth.admin.updateUserById(userId, {
        user_metadata: {
          expo_push_token: token,
          push_platform: dto.platform ?? "unknown",
        },
      })
      .catch(() => null);

    return { ok: true, registered: true };
  }

  @Get("notifications")
  async listNotifications(@Headers("authorization") auth: string) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const readSet = this.readIds.get(userId) ?? new Set<string>();

    const [rideRows, pingRows, joinRows, expenseRows] = await Promise.all([
      this.reads.list(
        userId,
        Prisma.sql`
          select r.id, r.title, r.start_time as "startTime", r.status
          from public.rides r
          left join public.ride_participants rp
            on rp.ride_id = r.id and rp.user_id = ${userId}::uuid
          where (r.captain_id = ${userId}::uuid or rp.rsvp_status = 'going')
            and r.status in ('upcoming', 'ongoing')
          order by r.start_time asc
          limit 5
        `,
      ),
      this.reads.list(
        userId,
        Prisma.sql`
          select
            p.id,
            p.ride_id as "rideId",
            p.ping_type as "pingType",
            p.created_at as "createdAt",
            coalesce(pr.full_name, 'Rider') as "senderName"
          from public.ride_pings p
          join public.rides r on r.id = p.ride_id
          left join public.ride_participants rp
            on rp.ride_id = r.id and rp.user_id = ${userId}::uuid
          left join public.profiles pr on pr.id = p.user_id
          where (r.captain_id = ${userId}::uuid or rp.rsvp_status = 'going')
            and p.user_id <> ${userId}::uuid
          order by p.created_at desc
          limit 10
        `,
      ),
      this.reads.list(
        userId,
        Prisma.sql`
          select
            rp.ride_id as "rideId",
            rp.user_id as "memberId",
            r.title as "rideTitle",
            coalesce(pr.full_name, 'A rider') as "memberName",
            r.start_time as "createdAt"
          from public.ride_participants rp
          join public.rides r on r.id = rp.ride_id
          left join public.profiles pr on pr.id = rp.user_id
          where r.captain_id = ${userId}::uuid
            and rp.user_id <> ${userId}::uuid
            and rp.rsvp_status = 'going'
          limit 8
        `,
      ),
      this.reads.list(
        userId,
        Prisma.sql`
          select
            e.id,
            e.ride_id as "rideId",
            e.title,
            e.amount::float8 as amount,
            e.currency,
            e.created_at as "createdAt",
            coalesce(pr.full_name, 'Pack member') as "payerName"
          from public.ride_expenses e
          join public.rides r on r.id = e.ride_id
          left join public.ride_participants rp
            on rp.ride_id = r.id and rp.user_id = ${userId}::uuid
          left join public.profiles pr on pr.id = e.paid_by_user_id
          where (r.captain_id = ${userId}::uuid or rp.rsvp_status = 'going')
            and e.paid_by_user_id <> ${userId}::uuid
          order by e.created_at desc
          limit 8
        `,
      ),
    ]);

    const items: RiderNotificationItem[] = [];

    for (const r of Array.isArray(rideRows) ? rideRows : []) {
      const id = `ride-rem-${r.id}`;
      items.push({
        id,
        type: "ride_reminder",
        title: `Upcoming ride: ${r.title}`,
        body: `Starts ${new Date(r.startTime).toLocaleString()}`,
        read: readSet.has(id),
        createdAt: String(r.startTime),
        rideId: r.id,
      });
    }

    for (const p of Array.isArray(pingRows) ? pingRows : []) {
      const isSos = String(p.pingType).toUpperCase() === "SOS";
      const id = `ping-${p.id}`;
      items.push({
        id,
        type: isSos ? "sos" : "hazard_nearby",
        title: isSos
          ? `SOS alert from ${p.senderName}`
          : `Hazard reported by ${p.senderName}`,
        body: isSos
          ? "Tap to view live pack location and assist."
          : "Road hazard flagged ahead on your active route.",
        read: readSet.has(id),
        createdAt: String(p.createdAt),
        rideId: p.rideId,
      });
    }

    for (const j of Array.isArray(joinRows) ? joinRows : []) {
      const id = `join-${j.rideId}-${j.memberId}`;
      items.push({
        id,
        type: "rider_joined",
        title: `${j.memberName} joined ${j.rideTitle}`,
        body: "Tap to view updated pack roster.",
        read: readSet.has(id),
        createdAt: String(j.createdAt),
        rideId: j.rideId,
      });
    }

    for (const e of Array.isArray(expenseRows) ? expenseRows : []) {
      const id = `exp-${e.id}`;
      items.push({
        id,
        type: "settlement_request",
        title: `${e.payerName} added ${e.title}`,
        body: `${e.currency || "INR"} ${Math.round(Number(e.amount))} split with pack.`,
        read: readSet.has(id),
        createdAt: String(e.createdAt),
        rideId: e.rideId,
      });
    }

    items.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    return {
      unreadCount: items.filter((n) => !n.read).length,
      notifications: items,
    };
  }

  @Patch("notifications/:id/read")
  async markRead(
    @Headers("authorization") auth: string,
    @Param("id") notificationId: string,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const set = this.readIds.get(userId) ?? new Set<string>();
    set.add(notificationId);
    this.readIds.set(userId, set);
    return { ok: true, id: notificationId, read: true };
  }
}
