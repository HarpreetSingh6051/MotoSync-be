import { SupabaseService } from "../supabase/supabase.service";
import {
  All,
  Controller,
  Param,
  Req,
  Res,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Request, Response } from "express";

/** Narrow Auth gateway: the upstream host and API key are server configuration. */
@Controller("auth/v1")
export class AuthController {
  constructor(
    private readonly config: ConfigService,
    private readonly db: SupabaseService,
  ) {}
  private async activeStaff(id?: string) {
    if (!id) return false;
    const { data, error } = await this.db
      .getAdminClient()
      .from("admin_users")
      .select("id")
      .eq("id", id)
      .eq("status", "active")
      .maybeSingle();
    if (error)
      throw new ServiceUnavailableException("Cannot check staff access");
    return !!data;
  }
  @All(":action")
  async forward(
    @Param("action") action: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const methods: Record<string, string[]> = {
      token: ["POST"],
      user: ["GET", "PUT"],
      logout: ["POST"],
    };
    if (!methods[action]?.includes(req.method))
      return res.status(404).json({ message: "Unsupported auth operation" });
    const base = this.config.get<string>("SUPABASE_URL");
    const key = this.config.get<string>("SUPABASE_ANON_KEY");
    if (!base || !key)
      throw new ServiceUnavailableException(
        "Backend Supabase Auth is not configured",
      );
    if (action !== "token") {
      const token = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
      if (!token)
        return res.status(401).json({ message: "Staff sign-in required" });
      const { data, error } = await this.db.getClient().auth.getUser(token);
      if (error || !(await this.activeStaff(data.user?.id)))
        return res.status(403).json({ message: "Staff sign-in required" });
    }
    const target = new URL(`${base.replace(/\/$/, "")}/auth/v1/${action}`);
    for (const name of ["grant_type", "scope"])
      if (typeof req.query[name] === "string")
        target.searchParams.set(name, req.query[name] as string);
    try {
      const upstream = await fetch(target, {
        method: req.method,
        headers: {
          apikey: key,
          "Content-Type": "application/json",
          ...(req.headers.authorization
            ? { Authorization: req.headers.authorization }
            : {}),
        },
        body: req.method === "GET" ? undefined : JSON.stringify(req.body || {}),
        signal: AbortSignal.timeout(15000),
      });
      res.setHeader("Cache-Control", "no-store");
      const text = await upstream.text();
      if (
        action === "token" &&
        upstream.status >= 200 &&
        upstream.status < 300
      ) {
        const grant = JSON.parse(text);
        if (!(await this.activeStaff(grant.user?.id)))
          return res
            .status(403)
            .json({ message: "Use the rider sign-in screen" });
      }
      return res.status(upstream.status).type("application/json").send(text);
    } catch {
      throw new ServiceUnavailableException(
        "Cannot reach authentication provider. Retry shortly",
      );
    }
  }
}
