import { Module } from "@nestjs/common";
import { RiderAuthModule } from "../../rider-auth/module";
import { LiveModule } from "../../live.module";
import { RidesController } from "./rides.controller";
import { RidesService } from "./rides.service";

@Module({
  imports: [RiderAuthModule, LiveModule],
  controllers: [RidesController],
  providers: [RidesService],
  exports: [RidesService],
})
export class RidesModule {}
