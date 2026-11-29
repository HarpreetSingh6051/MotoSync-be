import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { RiderDatabase } from "./database";

// Run feed reads under the existing Postgres rider policies, including nested records.
@Injectable()
export class RiderReads {
  constructor(private db: RiderDatabase) {}
  async list(id: string, sql: Prisma.Sql) {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`set local role authenticated`;
      await tx.$queryRaw`select set_config('request.jwt.claims',${JSON.stringify({ sub: id, role: "authenticated" })},true), set_config('request.jwt.claim.sub',${id},true)`;
      return tx.$queryRaw(sql);
    });
  }
}
