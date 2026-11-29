import { RiderReads } from "./reads";
import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { SupabaseModule } from "../supabase/supabase.module";
import { RiderDatabase } from "./database";
import { RiderAuthService } from "./service";
import { AuthLimit, RiderAuthController } from "./controller";
import { RegisteredRiderGuard } from "./registered-rider.guard";
import { InviteService } from "./invite.service";
@Module({
  imports: [JwtModule.register({}), SupabaseModule],
  controllers: [RiderAuthController],
  providers: [
    RiderReads,
    RiderDatabase,
    RiderAuthService,
    AuthLimit,
    RegisteredRiderGuard,
    InviteService,
  ],
  exports: [
    RiderReads,
    RiderDatabase,
    RiderAuthService,
    RegisteredRiderGuard,
    InviteService,
  ],
})
export class RiderAuthModule {}
