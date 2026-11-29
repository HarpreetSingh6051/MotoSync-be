import { RiderAuthModule } from "./rider-auth/module";
import { AnnouncementsController } from "./announcements.controller";
import { HomeController } from "./home.controller";
import { LiveModule } from "./live.module";
import { PacksController } from "./packs.controller";
import { RiderController } from "./rider.controller";
import { AuthController } from "./auth/auth.controller";
import { APP_GUARD } from "@nestjs/core";
import { AdminGuard } from "./auth/admin.guard";
import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { SupabaseModule } from "./supabase/supabase.module";
import { HealthModule } from "./modules/health/health.module";
import { UsersModule } from "./modules/users/users.module";
import { RidesModule } from "./modules/rides/rides.module";
import { ClubsModule } from "./modules/clubs/clubs.module";
import { PlansModule } from "./modules/plans/plans.module";
import { FlagsModule } from "./modules/flags/flags.module";
import { SoundsModule } from "./modules/sounds/sounds.module";
import { CampaignsModule } from "./modules/campaigns/campaigns.module";
import { AdminModule } from "./modules/admin/admin.module";
import { ReportsModule } from "./modules/reports/reports.module";
import { ExpensesModule } from "./modules/expenses/expenses.module";
import { ProfileModule } from "./modules/profile/profile.module";
import { NotificationsModule } from "./modules/notifications/notifications.module";

@Module({
  controllers: [AuthController, AnnouncementsController, HomeController, PacksController, RiderController],
  providers: [{ provide: APP_GUARD, useClass: AdminGuard }],
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: [".env.local", ".env"],
    }),
    SupabaseModule,
    RiderAuthModule,
    LiveModule,
    HealthModule,
    UsersModule,
    RidesModule,
    ClubsModule,
    PlansModule,
    FlagsModule,
    SoundsModule,
    CampaignsModule,
    AdminModule,
    ReportsModule,
    ExpensesModule,
    ProfileModule,
    NotificationsModule,
  ],
})
export class AppModule {}

