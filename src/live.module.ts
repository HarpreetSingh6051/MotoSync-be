import { Module } from "@nestjs/common";
import { RiderAuthModule } from "./rider-auth/module";
import { LiveGateway } from "./live.gateway";
import { SosController } from "./sos.controller";

@Module({
  imports: [RiderAuthModule],
  providers: [LiveGateway],
  controllers: [SosController],
  exports: [LiveGateway],
})
export class LiveModule {}
