import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import { RiderAuthService } from "./service";

/**
 * Rejects anonymous guest sessions on endpoints restricted to registered riders
 * (creating rides, creating/settling expenses, editing garage).
 */
@Injectable()
export class RegisteredRiderGuard implements CanActivate {
  constructor(private readonly authService: RiderAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{
      headers?: Record<string, string | string[] | undefined>;
      riderSession?: unknown;
    }>();
    const rawAuth = req.headers?.authorization;
    const auth = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    const session = await this.authService.identity(auth || "");
    if (session.account?.isGuest) {
      throw new ForbiddenException(
        "Registered rider account required for this action.",
      );
    }
    req.riderSession = session;
    return true;
  }
}
