import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  Headers,
  HttpCode,
  HttpException,
  Injectable,
  Post,
  Req,
  Res,
  UseGuards,
  Header,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiTags,
  ApiOkResponse,
  ApiCreatedResponse,
  ApiTooManyRequestsResponse,
} from "@nestjs/swagger";
import { Request, Response } from "express";
import { createHash } from "crypto";
import { RiderAuthService } from "./service";
import { RiderDatabase } from "./database";
import { LoginDto, RegisterDto, RefreshDto, RiderGrantDto } from "./dto";

@Injectable()
export class AuthLimit implements CanActivate {
  constructor(private db: RiderDatabase) {}
  async canActivate(ctx: ExecutionContext) {
    const http = ctx.switchToHttp(),
      req = http.getRequest<Request>(),
      res = http.getResponse<Response>();
    const operation = ctx.getHandler().name;
    const key = createHash("sha256")
      .update(
        operation + "|" + (req.ip || req.socket.remoteAddress || "unknown"),
      )
      .digest("hex");
    const limit = operation === "refresh" ? 120 : 20;
    const [bucket] = await this.db.$queryRaw<
      { count: number; seconds: number }[]
    >`
      insert into rider_auth.rate_windows(key,count,until_at) values(${key},1,now()+interval '5 minutes')
      on conflict(key) do update set count=case when rate_windows.until_at<=now() then 1 else rate_windows.count+1 end,
      until_at=case when rate_windows.until_at<=now() then excluded.until_at else rate_windows.until_at end
      returning count,ceil(extract(epoch from until_at-now()))::int as seconds`;
    if (Math.random() < 0.01)
      await this.db
        .$executeRaw`delete from rider_auth.rate_windows where until_at<now()`;
    res.setHeader("Cache-Control", "no-store");
    if (bucket.count > limit) {
      res.setHeader("Retry-After", bucket.seconds);
      throw new HttpException(
        {
          message: "Too many attempts. Try again shortly.",
          retryAfter: bucket.seconds,
        },
        429,
      );
    }
    return true;
  }
}

const cookieName = "motosync_refresh";
function browser(req: Request) {
  return req.get("x-motosync-client") === "web";
}
function refreshToken(req: Request, body: RefreshDto) {
  return browser(req)
    ? req.headers.cookie
        ?.split(";")
        .map((v) => v.trim())
        .find((v) => v.startsWith(cookieName + "="))
        ?.slice(cookieName.length + 1)
    : body?.refreshToken;
}
function cookieOptions(req: Request) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production" || req.secure,
    sameSite: "strict" as const,
    path: req.originalUrl.split("?")[0].replace(/\/[^/]+$/, "") || "/auth",
  };
}
@Controller("auth")
@ApiTags("Rider auth")
@ApiTooManyRequestsResponse({
  description: "Retry after the indicated number of seconds.",
})
@UseGuards(AuthLimit)
export class RiderAuthController {
  constructor(private auth: RiderAuthService) {}
  private async deliver(
    req: Request,
    res: Response,
    operation: ReturnType<RiderAuthService["create"]>,
  ) {
    const pair = await operation;
    if (!browser(req)) return pair;
    res.cookie(cookieName, pair.refreshToken, {
      ...cookieOptions(req),
      maxAge: 30 * 86400000,
    });
    return { accessToken: pair.accessToken, user: pair.user };
  }
  @ApiCreatedResponse({ type: RiderGrantDto }) @Post("register") register(
    @Body() body: RegisterDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.deliver(req, res, this.auth.create(body));
  }
  @ApiOkResponse({ type: RiderGrantDto }) @Post("login") @HttpCode(200) login(
    @Body() body: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.deliver(req, res, this.auth.login(body));
  }
  @ApiCreatedResponse({ type: RiderGrantDto }) @Post("guest") guest(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.deliver(req, res, this.auth.create());
  }
  @ApiOkResponse({ type: RiderGrantDto })
  @Post("refresh")
  @HttpCode(200)
  refresh(
    @Body() body: RefreshDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.deliver(req, res, this.auth.refresh(refreshToken(req, body)));
  }
  @ApiCreatedResponse({ type: RiderGrantDto })
  @ApiBearerAuth()
  @Post("upgrade-guest")
  upgrade(
    @Headers("authorization") header: string,
    @Body() body: RegisterDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.deliver(req, res, this.auth.upgrade(header, body));
  }
  @ApiCreatedResponse({ type: RiderGrantDto })
  @ApiBearerAuth()
  @Post("migrate")
  migrate(
    @Headers("authorization") header: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.deliver(req, res, this.auth.migrate(header));
  }
  @Post("logout") @HttpCode(204) async logout(
    @Body() body: RefreshDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.auth.logout(refreshToken(req, body));
    if (browser(req)) res.clearCookie(cookieName, cookieOptions(req));
  }
}
