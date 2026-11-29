import { Module } from "@nestjs/common";
import { RiderAuthModule } from "./rider-auth/module";
import { LiveGateway } from "./live.gateway";

@Module({
  imports: [RiderAuthModule],
  providers: [LiveGateway],
  exports: [LiveGateway],
})
export class LiveModule {}
