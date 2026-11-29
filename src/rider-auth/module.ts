import { RiderReads } from "./reads";
import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { SupabaseModule } from "../supabase/supabase.module";
import { RiderDatabase } from "./database";
import { RiderAuthService } from "./service";
import { AuthLimit, RiderAuthController } from "./controller";
@Module({
  imports: [JwtModule.register({}), SupabaseModule],
  controllers: [RiderAuthController],
  providers: [RiderReads, RiderDatabase, RiderAuthService, AuthLimit],
  exports: [RiderReads, RiderDatabase, RiderAuthService],
})
export class RiderAuthModule {}
