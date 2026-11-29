import {
  ConflictException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { Prisma, RiderAccount } from "@prisma/client";
import {
  randomBytes,
  randomUUID,
  createHash,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import { compare } from "bcryptjs";
import { RiderDatabase } from "./database";
import { RegisterDto, LoginDto } from "./dto";
import { SupabaseService } from "../supabase/supabase.service";

const derive = promisify(scrypt);
const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const issuer = "motosync",
  audience = "rider-api";
const denied = () =>
  new UnauthorizedException("Your session has expired. Sign in again.");
type Tx = Prisma.TransactionClient;
async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  return (
    salt + ":" + ((await derive(password, salt, 64)) as Buffer).toString("hex")
  );
}
async function matches(password: string, stored?: string | null) {
  if (stored?.startsWith("$2")) return compare(password, stored);
  const [salt, hash] = (stored || "").split(":");
  const candidate = (await derive(
    password,
    salt || "missing-account",
    64,
  )) as Buffer;
  const expected = Buffer.from(hash || "", "hex");
  return (
    expected.length === candidate.length && timingSafeEqual(expected, candidate)
  );
}

@Injectable()
export class RiderAuthService {
  constructor(
    private db: RiderDatabase,
    private config: ConfigService,
    private jwt: JwtService,
    private legacy: SupabaseService,
  ) {}
  private secret() {
    const value = this.config.get<string>("RIDER_JWT_SECRET");
    if (!value || Buffer.byteLength(value) < 32)
      throw new ServiceUnavailableException(
        "Rider authentication is not configured.",
      );
    return value;
  }
  private async active(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<
      { id: string }[]
    >`select id from public.profiles where id=${id}::uuid and is_rider and status='active' and not exists (select 1 from public.admin_users where id=${id}::uuid)`;
    if (!rows.length)
      throw new ForbiddenException("An active rider account is required.");
  }
  private issue(user: RiderAccount, sid: string, refreshToken: string) {
    const accessToken = this.jwt.sign(
      { sub: user.id, sid },
      {
        secret: this.secret(),
        issuer,
        audience,
        algorithm: "HS256",
        expiresIn: "15m",
      },
    );
    return {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        isGuest: user.isGuest,
      },
    };
  }
  private async open(tx: Tx, user: RiderAccount) {
    await this.active(tx, user.id);
    const token = randomBytes(32).toString("base64url"),
      id = randomUUID();
    await tx.riderSession.create({
      data: {
        id,
        accountId: user.id,
        digest: digest(token),
        expiresAt: new Date(Date.now() + 30 * 86400000),
      },
    });
    return this.issue(user, id, token);
  }
  private async unique<T>(operation: () => Promise<T>) {
    try {
      return await operation();
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === "P2002"
      )
        throw new ConflictException("This email is already registered.");
      throw e;
    }
  }
  async create(body?: RegisterDto) {
    const id = randomUUID(),
      name = body?.name || "Guest rider";
    const passwordHash = body ? await hashPassword(body.password) : null;
    return this.unique(() =>
      this.db.$transaction(async (tx) => {
        await tx.$executeRaw`insert into public.profiles(id,handle,full_name,city,country,primary_bike) values (${id}::uuid,${"r_" + id.replaceAll("-", "").slice(0, 22)},${name},null,null,null)`;
        const user = await tx.riderAccount.create({
          data: { id, email: body?.email, passwordHash, name, isGuest: !body },
        });
        return this.open(tx, user);
      }),
    );
  }
  async login(body: LoginDto) {
    const user = await this.db.riderAccount.findUnique({
      where: { email: body.email },
    });
    if (!(await matches(body.password, user?.passwordHash)) || !user)
      throw new UnauthorizedException("Email or password is incorrect.");
    return this.db.$transaction((tx) => this.open(tx, user));
  }
  async identity(header?: string) {
    const token = header?.match(/^Bearer (\S+)$/i)?.[1];
    if (!token) throw denied();
    const secret = this.secret();
    let claims: { sub: string; sid: string };
    try {
      claims = this.jwt.verify(token, {
        secret,
        issuer,
        audience,
        algorithms: ["HS256"],
      });
    } catch {
      throw denied();
    }
    const session = await this.db.riderSession.findFirst({
      where: {
        id: claims.sid,
        accountId: claims.sub,
        expiresAt: { gt: new Date() },
      },
      include: { account: true },
    });
    if (!session) throw denied();
    await this.active(this.db, session.accountId);
    return session;
  }
  async refresh(token?: string) {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw denied();
    return this.db.$transaction(async (tx) => {
      const old = digest(token);
      const session = await tx.riderSession.findUnique({
        where: { digest: old },
        include: { account: true },
      });
      if (!session || session.expiresAt <= new Date()) throw denied();
      const next = randomBytes(32).toString("base64url");
      const updated = await tx.riderSession.updateMany({
        where: { id: session.id, digest: old, expiresAt: { gt: new Date() } },
        data: { digest: digest(next) },
      });
      if (!updated.count) throw denied();
      await this.active(tx, session.accountId);
      return this.issue(session.account, session.id, next);
    });
  }
  async upgrade(header: string, body: RegisterDto) {
    const session = await this.identity(header),
      id = session.accountId;
    const passwordHash = await hashPassword(body.password);
    return this.unique(() =>
      this.db.$transaction(async (tx) => {
        const result = await tx.riderAccount.updateMany({
          where: { id, isGuest: true },
          data: {
            email: body.email,
            name: body.name,
            passwordHash,
            isGuest: false,
          },
        });
        if (!result.count)
          throw new ConflictException("This account is already registered.");
        await tx.$executeRaw`update public.profiles set full_name=${body.name} where id=${id}::uuid`;
        await tx.riderSession.deleteMany({ where: { accountId: id } });
        return this.open(
          tx,
          await tx.riderAccount.findUniqueOrThrow({ where: { id } }),
        );
      }),
    );
  }
  async logout(token?: string) {
    if (token)
      await this.db.riderSession.deleteMany({
        where: { digest: digest(token) },
      });
  }
  async migrate(header: string) {
    if (this.config.get("RIDER_LEGACY_MIGRATION_ENABLED") !== "true")
      throw new ForbiddenException("Legacy session exchange is closed.");
    const token = header?.match(/^Bearer (\S+)$/i)?.[1];
    if (!token) throw denied();
    const { data, error } = await this.legacy.getClient().auth.getUser(token);
    if (error || !data.user) throw denied();
    const user = await this.db.riderAccount.findUnique({
      where: { legacyId: data.user.id },
    });
    if (!user) throw denied();
    return this.db.$transaction((tx) => this.open(tx, user));
  }
}
