import { Module } from "@nestjs/common";
import { RiderAuthModule } from "../../rider-auth/module";
import { RiderProfileController } from "./profile.controller";

@Module({
  imports: [RiderAuthModule],
  controllers: [RiderProfileController],
})
export class ProfileModule {}
