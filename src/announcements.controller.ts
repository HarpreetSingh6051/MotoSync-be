import { Controller, Get, Headers, Query } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { RiderAuthService } from "./rider-auth/service";
import { RiderReads } from "./rider-auth/reads";
@Controller("announcements")
export class AnnouncementsController {
  constructor(
    private auth: RiderAuthService,
    private reads: RiderReads,
  ) {}
  @Get() async feed(
    @Headers("authorization") header: string,
    @Query("page") page = "1",
  ) {
    const user = await this.auth.identity(header);
    const n = Math.max(1, Math.floor(Number(page) || 1));
    return this.reads.list(
      user.accountId,
      Prisma.sql`select id,title,body,audience,club_id,publish_at,expires_at from public.platform_announcements order by publish_at desc,id limit 25 offset ${(n - 1) * 25}`,
    );
  }
}
