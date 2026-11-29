import { Module } from "@nestjs/common";
import { RiderAuthModule } from "../../rider-auth/module";
import { ExpensesController } from "./expenses.controller";

@Module({
  imports: [RiderAuthModule],
  controllers: [ExpensesController],
})
export class ExpensesModule {}
