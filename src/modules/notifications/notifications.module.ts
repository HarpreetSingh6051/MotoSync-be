import { Module } from "@nestjs/common";
import { RiderAuthModule } from "../../rider-auth/module";
import { NotificationsController } from "./notifications.controller";

@Module({
  imports: [RiderAuthModule],
  controllers: [NotificationsController],
})
export class NotificationsModule {}
