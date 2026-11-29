import { INestApplication, ValidationPipe } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { io, type Socket } from "socket.io-client";
import { AppModule } from "../app.module";
import { RiderDatabase } from "../rider-auth/database";
import { SupabaseService } from "../supabase/supabase.service";
import { LiveGateway } from "../live.gateway";
import { RidesController } from "../modules/rides/rides.controller";

process.env.RIDER_JWT_SECRET =
  process.env.RIDER_JWT_SECRET ||
  "test-rider-jwt-secret-must-be-at-least-32-bytes-long";
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:54321";
process.env.SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "anon-test-key";
process.env.SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY || "service-test-key";

function toPgParams(
  strings: TemplateStringsArray | Prisma.Sql,
  values: unknown[],
): { text: string; params: unknown[] } {
  if (typeof strings === "object" && "strings" in strings && "values" in strings) {
    const sqlObj = strings as unknown as { strings: string[]; values: unknown[] };
    return buildQuery(sqlObj.strings, sqlObj.values);
  }
  return buildQuery(Array.from(strings as TemplateStringsArray), values);
}

function buildQuery(
  parts: readonly string[],
  rawValues: readonly unknown[],
): { text: string; params: unknown[] } {
  const params: unknown[] = [];
  let text = "";

  const appendSql = (p: readonly string[], v: readonly unknown[]) => {
    for (let i = 0; i < p.length; i++) {
      text += p[i];
      if (i < v.length) {
        const val = v[i];
        if (
          val &&
          typeof val === "object" &&
          "strings" in (val as any) &&
          "values" in (val as any)
        ) {
          const nested = val as { strings: string[]; values: unknown[] };
          appendSql(nested.strings, nested.values);
        } else {
          params.push(val instanceof Date ? val.toISOString() : val);
          text += `$${params.length}`;
        }
      }
    }
  };

  appendSql(parts, rawValues);
  return { text, params };
}

class PgliteRiderDatabase {
  private txChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly pg: PGlite) {}

  async $queryRaw<T = any>(
    strings: TemplateStringsArray | Prisma.Sql,
    ...values: unknown[]
  ): Promise<T> {
    const { text, params } = toPgParams(strings, values);
    const res = await this.pg.query(text, params);
    return res.rows as T;
  }

  async $executeRaw(
    strings: TemplateStringsArray | Prisma.Sql,
    ...values: unknown[]
  ): Promise<number> {
    const { text, params } = toPgParams(strings, values);
    const res = await this.pg.query(text, params);
    return res.affectedRows ?? 0;
  }

  async $transaction<T>(fn: (tx: this) => Promise<T>): Promise<T> {
    const prev = this.txChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.txChain = prev.then(() => gate);
    await prev;
    try {
      await this.pg.query("BEGIN");
      const result = await fn(this);
      await this.pg.query("COMMIT");
      return result;
    } catch (err) {
      await this.pg.query("ROLLBACK").catch(() => null);
      throw err;
    } finally {
      release();
    }
  }

  get riderAccount() {
    const pg = this.pg;
    return {
      findFirst: async () => null,
      findUnique: async () => null,
    };
  }

  get riderSession() {
    const pg = this.pg;
    return {
      findFirst: async (args: {
        where: { id: string; accountId: string; expiresAt: { gt: Date } };
      }) => {
        const res = await pg.query(
          `select
             s.id,
             s.account_id as "accountId",
             s.expires_at as "expiresAt",
             a.id as "accId",
             a.email,
             a.name,
             a.is_guest as "isGuest"
           from rider_auth.sessions s
           join rider_auth.accounts a on a.id = s.account_id
           where s.id = $1::uuid
             and s.account_id = $2::uuid
             and s.expires_at > $3::timestamptz
           limit 1`,
          [args.where.id, args.where.accountId, args.where.expiresAt.gt.toISOString()],
        );
        const r = res.rows[0] as any;
        if (!r) return null;
        return {
          id: r.id,
          accountId: r.accountId,
          expiresAt: r.expiresAt,
          account: {
            id: r.accId,
            email: r.email,
            name: r.name,
            isGuest: r.isGuest,
          },
        };
      },
    };
  }
}

function createPgliteSupabaseService(pg: PGlite): Partial<SupabaseService> {
  const buildAdmin = () => ({
    from: (table: string) => {
      const state: {
        filters: { col: string; val: unknown }[];
        selectCols?: string;
        countMode?: boolean;
      } = { filters: [] };

      const whereClause = () => {
        if (!state.filters.length) return { sql: "", params: [] as unknown[] };
        const parts: string[] = [];
        const params: unknown[] = [];
        for (const f of state.filters) {
          params.push(f.val);
          parts.push(`${f.col} = $${params.length}`);
        }
        return { sql: `where ${parts.join(" and ")}`, params };
      };

      const builder: any = {
        select: (cols = "*", opts?: { count?: string; head?: boolean }) => {
          state.selectCols = cols;
          state.countMode = Boolean(opts?.count);
          return builder;
        },
        eq: (col: string, val: unknown) => {
          state.filters.push({ col, val });
          return builder;
        },
        maybeSingle: async () => {
          const { sql, params } = whereClause();
          const res = await pg.query(
            `select ${state.selectCols || "*"} from public.${table} ${sql} limit 1`,
            params,
          );
          return { data: res.rows[0] ?? null, error: null };
        },
        single: async () => {
          const { sql, params } = whereClause();
          const res = await pg.query(
            `select ${state.selectCols || "*"} from public.${table} ${sql} limit 1`,
            params,
          );
          return { data: res.rows[0] ?? null, error: null };
        },
        then: (resolve: any, reject: any) => {
          const { sql, params } = whereClause();
          const q = state.countMode
            ? `select count(*)::int as cnt from public.${table} ${sql}`
            : `select ${state.selectCols || "*"} from public.${table} ${sql}`;
          pg.query(q, params)
            .then((res) =>
              resolve(
                state.countMode
                  ? { count: Number((res.rows[0] as any)?.cnt ?? 0), data: null, error: null }
                  : { data: res.rows, error: null },
              ),
            )
            .catch(reject);
        },
        insert: (row: Record<string, any>) => {
          const cols = Object.keys(row);
          const vals = cols.map((c) => {
            const v = row[c];
            if (v && typeof v === "object" && !(v instanceof Date)) {
              return JSON.stringify(v);
            }
            return v;
          });
          const placeholders = cols.map((_, i) => `$${i + 1}`).join(", ");
          const exec = pg.query(
            `insert into public.${table} (${cols.join(", ")}) values (${placeholders}) returning *`,
            vals,
          );
          return {
            select: () => ({
              single: async () => {
                const res = await exec;
                return { data: res.rows[0] ?? null, error: null };
              },
            }),
          };
        },
        update: (patch: Record<string, any>) => ({
          eq: (col: string, val: unknown) => {
            const keys = Object.keys(patch);
            const vals = keys.map((k) => {
              const v = patch[k];
              if (v && typeof v === "object" && !(v instanceof Date)) {
                return JSON.stringify(v);
              }
              return v;
            });
            const sets = keys.map((k, i) => `${k} = $${i + 1}`).join(", ");
            vals.push(val);
            const exec = pg.query(
              `update public.${table} set ${sets} where ${col} = $${vals.length} returning *`,
              vals,
            );
            return {
              select: () => ({
                single: async () => {
                  const res = await exec;
                  return { data: res.rows[0] ?? null, error: null };
                },
              }),
              then: (resolve: any, reject: any) => {
                exec.then((r) => resolve({ data: r.rows, error: null })).catch(reject);
              },
            };
          },
        }),
        upsert: (row: Record<string, any>, opts?: { onConflict?: string }) => {
          const cols = Object.keys(row);
          const vals = cols.map((c) => {
            const v = row[c];
            if (v && typeof v === "object" && !(v instanceof Date)) {
              return JSON.stringify(v);
            }
            return v;
          });
          const placeholders = cols.map((_, i) => `$${i + 1}`).join(", ");
          const conflict = opts?.onConflict ? `on conflict (${opts.onConflict})` : "";
          const updates = cols.map((c) => `${c} = excluded.${c}`).join(", ");
          const sql = conflict
            ? `insert into public.${table} (${cols.join(", ")}) values (${placeholders}) ${conflict} do update set ${updates} returning *`
            : `insert into public.${table} (${cols.join(", ")}) values (${placeholders}) returning *`;
          const exec = pg.query(sql, vals);
          return {
            select: () => ({
              single: async () => {
                const res = await exec;
                return { data: res.rows[0] ?? null, error: null };
              },
            }),
            then: (resolve: any, reject: any) => {
              exec.then((r) => resolve({ data: r.rows, error: null })).catch(reject);
            },
          };
        },
      };
      return builder;
    },
    auth: {
      admin: {
        getUserById: async () => ({ data: { user: null } }),
        updateUserById: async () => ({ data: { user: null } }),
      },
    },
  });

  return {
    getAdminClient: buildAdmin as any,
    getClient: buildAdmin as any,
  };
}

async function initRealPostgresFromMigrations(): Promise<PGlite> {
  const pg = new PGlite();

  // Supabase-compatible stubs for standalone Postgres
  await pg.exec(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then
        create role authenticated;
      end if;
      if not exists (select 1 from pg_roles where rolname = 'anon') then
        create role anon;
      end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then
        create role service_role;
      end if;
    end $$;

    create schema if not exists supabase_migrations;
    create table if not exists supabase_migrations.schema_migrations (
      version text primary key,
      name text,
      statements text[]
    );

    create schema if not exists auth;
    create table if not exists auth.users (
      id uuid primary key,
      email text,
      encrypted_password text,
      email_confirmed_at timestamptz,
      raw_user_meta_data jsonb default '{}'::jsonb,
      is_anonymous boolean default false
    );
    create or replace function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    create or replace function auth.role() returns text language sql stable as $$
      select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'authenticated');
    $$;

    create domain public.geography as text;
    create or replace function public.ST_GeogFromText(t text) returns text language sql immutable as $$ select t; $$;
    create or replace function public.ST_Y(g text) returns double precision language sql immutable as $$ select 12.9716::double precision; $$;
    create or replace function public.ST_X(g text) returns double precision language sql immutable as $$ select 77.5946::double precision; $$;
    create or replace function public.ST_DWithin(a text, b text, d double precision) returns boolean language sql immutable as $$ select true; $$;
    create or replace function public.ST_MakePoint(x double precision, y double precision) returns text language sql immutable as $$ select format('POINT(%s %s)', x, y); $$;
    create or replace function public.ST_SetSRID(g text, srid integer) returns text language sql immutable as $$ select g; $$;
    create or replace function public.ST_Distance(a text, b text) returns double precision language sql immutable as $$ select 0::double precision; $$;
    create or replace function public.ST_AsGeoJSON(g text) returns text language sql immutable as $$ select '{"type":"Point","coordinates":[77.5946,12.9716]}'; $$;
    do $$ begin
      if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
        create publication supabase_realtime;
      end if;
    end $$;
  `);

  const migDir = join(__dirname, "..", "..", "supabase", "migrations");
  const m001 = readFileSync(join(migDir, "001_initial_schema.sql"), "utf8")
    .replace(/create extension if not exists [^;]+;/gi, "")
    .replace(/geography\(point,\s*4326\)/gi, "public.geography")
    .replace(/using gist/gi, "using btree")
    .replace(/using gin\s*\(([^)]+?)\s+gin_trgm_ops\)/gi, "using btree ($1)");
  await pg.exec(m001);

  const m002 = readFileSync(join(migDir, "002_functions_triggers.sql"), "utf8");
  await pg.exec(m002);

  const m003 = readFileSync(join(migDir, "003_rls_policies.sql"), "utf8");
  await pg.exec(m003);

  await pg.exec(`
    alter table public.profiles
      add column if not exists is_rider boolean not null default true,
      add column if not exists status text not null default 'active';
    create table if not exists public.admin_users (
      id uuid primary key
    );
  `);

  const m012 = readFileSync(join(migDir, "012_rider_auth.sql"), "utf8");
  await pg.exec(m012);

  const m013 = readFileSync(join(migDir, "013_security_batch2.sql"), "utf8");
  await pg.exec(m013);

  return pg;
}

describe("Batch 2: Real AppModule + Real Postgres + Real socket.io-client Integration", () => {
  let pg: PGlite;
  let dbAdapter: PgliteRiderDatabase;
  let supabaseMock: Partial<SupabaseService>;
  const jwt = new JwtService({});

  const captainId = "11111111-1111-4111-8111-111111111111";
  const riderAId = "22222222-2222-4222-8222-222222222222";
  const riderBId = "33333333-3333-4333-8333-333333333333";
  const outsiderId = "44444444-4444-4444-8444-444444444444";

  async function seedUser(id: string, name: string, email: string | null, isGuest = false) {
    const sid = randomUUID();
    await pg.query(`insert into auth.users (id, email) values ($1::uuid, $2) on conflict (id) do nothing`, [id, email]);
    await pg.query(
      `insert into public.profiles (id, handle, full_name, is_rider, status) values ($1::uuid, $2, $3, true, 'active') on conflict (id) do nothing`,
      [id, `${name.toLowerCase().replace(/\s+/g, "_")}_${id.slice(0, 4)}`, name],
    );
    await pg.query(
      `insert into rider_auth.accounts (id, email, name, is_guest) values ($1::uuid, $2, $3, $4) on conflict (id) do nothing`,
      [id, email, name, isGuest],
    );
    const digest = createHash("sha256").update(`rt-${id}`).digest("hex");
    await pg.query(
      `insert into rider_auth.sessions (id, account_id, digest, expires_at) values ($1::uuid, $2::uuid, $3, now() + interval '1 day')`,
      [sid, id, digest],
    );
    const token = jwt.sign(
      { sub: id, sid },
      {
        secret: process.env.RIDER_JWT_SECRET,
        issuer: "motosync",
        audience: "rider-api",
        algorithm: "HS256",
        expiresIn: "15m",
      },
    );
    return { id, sid, token };
  }

  async function bootRealApp(): Promise<{ app: INestApplication; base: string }> {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(RiderDatabase)
      .useValue(dbAdapter)
      .overrideProvider(SupabaseService)
      .useValue(supabaseMock)
      .compile();

    const app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    await app.listen(0);
    const addr = app.getHttpServer().address();
    return { app, base: `http://127.0.0.1:${addr.port}` };
  }

  beforeAll(async () => {
    pg = await initRealPostgresFromMigrations();
    dbAdapter = new PgliteRiderDatabase(pg);
    supabaseMock = createPgliteSupabaseService(pg);
  });

  afterAll(async () => {
    if (pg) await pg.close();
  });

  it("verifies real LiveGateway wiring in AppModule and invite redemption across full server restart", async () => {
    const captain = await seedUser(captainId, "Captain", "cap@motosync.app");
    const riderA = await seedUser(riderAId, "Rider A", "a@motosync.app");

    // Server 1 boots and creates a ride + invite
    const s1 = await bootRealApp();
    const ridesCtrl = s1.app.get(RidesController);
    expect((ridesCtrl as any).liveGateway).toBeInstanceOf(LiveGateway);
    expect((ridesCtrl as any).invites).toBeDefined();

    const createRes = await fetch(`${s1.base}/rides`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${captain.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Restart Persistence Run",
        meetupLabel: "Hebbal Shell",
        startTime: new Date(Date.now() + 3600_000).toISOString(),
        maxRiders: 5,
        privacy: "invite_only",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(typeof created.code).toBe("string");
    expect(created.code.length).toBeGreaterThanOrEqual(20);

    // Shut down Server 1 completely
    await s1.app.close();

    // Boot Server 2 against the SAME Postgres database
    const s2 = await bootRealApp();
    const joinRes = await fetch(`${s2.base}/packs/join`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${riderA.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ code: created.code }),
    });
    expect(joinRes.status).toBe(201);
    const joined = await joinRes.json();
    expect(joined.rideId).toBe(created.ride.id);
    expect(joined.role).toBe("Pack Member");
    await s2.app.close();
  });

  it("two Nest processes race for the last seat: exactly one winner", async () => {
    const captain = await seedUser(captainId, "Captain", "cap@motosync.app");
    const riderA = await seedUser(riderAId, "Rider A", "a@motosync.app");
    const riderB = await seedUser(riderBId, "Rider B", "b@motosync.app");

    const s1 = await bootRealApp();
    const s2 = await bootRealApp();

    const rideId = randomUUID();
    await pg.query(
      `insert into public.rides (id, captain_id, title, route_summary, distance_label, distance_km, start_time, meetup_label, visibility, status, max_riders)
       values ($1::uuid, $2::uuid, 'Last Seat Race', 'Loop', '50 km', 50, now() + interval '1 hour', 'Gate', 'public', 'upcoming', 2)`,
      [rideId, captain.id],
    );
    await pg.query(
      `insert into public.ride_participants (ride_id, user_id, rsvp_status, formation_role, live_active)
       values ($1::uuid, $2::uuid, 'going', 'Road Captain', false)`,
      [rideId, captain.id],
    );

    const [resA, resB] = await Promise.all([
      fetch(`${s1.base}/rides/${rideId}/join`, {
        method: "POST",
        headers: { authorization: `Bearer ${riderA.token}` },
      }),
      fetch(`${s2.base}/rides/${rideId}/join`, {
        method: "POST",
        headers: { authorization: `Bearer ${riderB.token}` },
      }),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([201, 400]);

    const countRes = await pg.query(
      `select count(*)::int as cnt from public.ride_participants where ride_id = $1::uuid and rsvp_status = 'going'`,
      [rideId],
    );
    expect((countRes.rows[0] as any).cnt).toBe(2);

    await s1.app.close();
    await s2.app.close();
  });

  it("denies a registered outsider from settling an expense", async () => {
    const captain = await seedUser(captainId, "Captain", "cap@motosync.app");
    const riderA = await seedUser(riderAId, "Rider A", "a@motosync.app");
    const outsider = await seedUser(outsiderId, "Outsider", "out@motosync.app");

    const s1 = await bootRealApp();
    const rideId = randomUUID();
    const expenseId = randomUUID();

    await pg.query(
      `insert into public.rides (id, captain_id, title, route_summary, distance_label, distance_km, start_time, meetup_label, visibility, status, max_riders)
       values ($1::uuid, $2::uuid, 'Expense Ride', 'Loop', '40 km', 40, now() + interval '1 hour', 'Gate', 'public', 'ongoing', 10)`,
      [rideId, captain.id],
    );
    await pg.query(
      `insert into public.ride_participants (ride_id, user_id, rsvp_status, formation_role, live_active)
       values ($1::uuid, $2::uuid, 'going', 'Road Captain', true),
              ($1::uuid, $3::uuid, 'going', 'Pack Member', true)`,
      [rideId, captain.id, riderA.id],
    );
    await pg.query(
      `insert into public.ride_expenses (id, ride_id, paid_by_user_id, title, amount, currency, line_items)
       values ($1::uuid, $2::uuid, $3::uuid, 'Fuel', 600, 'INR', $4::jsonb)`,
      [
        expenseId,
        rideId,
        captain.id,
        JSON.stringify({ category: "Fuel", settledBy: [], splits: { [riderA.id]: 300 } }),
      ],
    );

    const outsiderRes = await fetch(`${s1.base}/expenses/${expenseId}/settle`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${outsider.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ debtorId: riderA.id }),
    });
    expect(outsiderRes.status).toBe(403);

    const validRes = await fetch(`${s1.base}/expenses/${expenseId}/settle`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${riderA.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ debtorId: riderA.id }),
    });
    expect(validRes.status).toBe(201);

    await s1.app.close();
  });

  it("enforces live admission, multi-socket presence, ride-end revocation, and passive socket expiry over real socket.io-client", async () => {
    const captain = await seedUser(captainId, "Captain", "cap@motosync.app");
    const riderA = await seedUser(riderAId, "Rider A", "a@motosync.app");
    const riderB = await seedUser(riderBId, "Rider B", "b@motosync.app");

    const s1 = await bootRealApp();
    const gateway = s1.app.get(LiveGateway);
    const rideId = randomUUID();

    await pg.query(
      `insert into public.rides (id, captain_id, title, route_summary, distance_label, distance_km, start_time, meetup_label, visibility, status, max_riders)
       values ($1::uuid, $2::uuid, 'Live Socket Ride', 'Hills', '80 km', 80, now() + interval '1 hour', 'Shell', 'public', 'upcoming', 10)`,
      [rideId, captain.id],
    );
    // Rider B only RSVP'd ('going', live_active = false)
    await pg.query(
      `insert into public.ride_participants (ride_id, user_id, rsvp_status, formation_role, live_active)
       values ($1::uuid, $2::uuid, 'going', 'Road Captain', false),
              ($1::uuid, $3::uuid, 'going', 'Pack Member', false),
              ($1::uuid, $4::uuid, 'going', 'Pack Member', false)`,
      [rideId, captain.id, riderA.id, riderB.id],
    );

    // Start ride -> Captain becomes live_active = true
    const startRes = await fetch(`${s1.base}/rides/${rideId}/start`, {
      method: "POST",
      headers: { authorization: `Bearer ${captain.token}` },
    });
    expect(startRes.status).toBe(201);

    // Gate 5: Rider B only RSVP'd (not started live) -> cannot GET /packs/:id or join_pack
    const rsvpOnlyRest = await fetch(`${s1.base}/packs/${rideId}`, {
      headers: { authorization: `Bearer ${riderB.token}` },
    });
    expect(rsvpOnlyRest.status).toBe(403);

    const sockB: Socket = io(`${s1.base}/live`, {
      auth: { token: riderB.token },
      transports: ["websocket"],
    });
    await new Promise<void>((resolve) => sockB.on("connect", () => resolve()));
    const bJoinRes = await new Promise<any>((resolve) =>
      sockB.emit("join_pack", { packId: rideId }, resolve),
    );
    expect(bJoinRes.ok).toBe(false);
    sockB.disconnect();

    // Captain sees Rider B as "Not riding" with null coordinates
    const capPackRes = await fetch(`${s1.base}/packs/${rideId}`, {
      headers: { authorization: `Bearer ${captain.token}` },
    });
    expect(capPackRes.status).toBe(200);
    const capPack = await capPackRes.json();
    const bEntry = capPack.pack.riders.find((r: any) => r.id === riderB.id);
    expect(bEntry.status).toBe("Not riding");
    expect(bEntry.lat).toBeNull();
    expect(bEntry.lng).toBeNull();

    // Gate 4: Rider A enters live mode and opens TWO sockets
    const liveJoinRes = await fetch(`${s1.base}/rides/${rideId}/live/join`, {
      method: "POST",
      headers: { authorization: `Bearer ${riderA.token}` },
    });
    expect(liveJoinRes.status).toBe(201);

    const capSock: Socket = io(`${s1.base}/live`, {
      auth: { token: captain.token },
      transports: ["websocket"],
    });
    const sockA1: Socket = io(`${s1.base}/live`, {
      auth: { token: riderA.token },
      transports: ["websocket"],
    });
    const sockA2: Socket = io(`${s1.base}/live`, {
      auth: { token: riderA.token },
      transports: ["websocket"],
    });
    await Promise.all([
      new Promise<void>((r) => capSock.on("connect", () => r())),
      new Promise<void>((r) => sockA1.on("connect", () => r())),
      new Promise<void>((r) => sockA2.on("connect", () => r())),
    ]);

    expect((await new Promise<any>((r) => capSock.emit("join_pack", { packId: rideId }, r))).ok).toBe(true);
    expect((await new Promise<any>((r) => sockA1.emit("join_pack", { packId: rideId }, r))).ok).toBe(true);
    expect((await new Promise<any>((r) => sockA2.emit("join_pack", { packId: rideId }, r))).ok).toBe(true);
    expect(gateway.getActiveSocketCount(rideId, riderA.id)).toBe(2);

    const leftEvents: any[] = [];
    capSock.on("rider_left", (p) => leftEvents.push(p));

    // Disconnecting sockA1 keeps Rider A's presence alive (no rider_left emitted)
    sockA1.disconnect();
    await new Promise((r) => setTimeout(r, 150));
    expect(gateway.getActiveSocketCount(rideId, riderA.id)).toBe(1);
    expect(leftEvents.filter((e) => e.riderId === riderA.id)).toHaveLength(0);

    // Ending/cancelling the ride revokes & disconnects sockA2 and capSock
    const revokedPromise = new Promise<any>((r) => sockA2.on("access_revoked", r));
    const cancelRes = await fetch(`${s1.base}/rides/${rideId}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${captain.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ status: "cancelled" }),
    });
    expect(cancelRes.status).toBe(200);
    await revokedPromise;
    await new Promise((r) => setTimeout(r, 100));
    expect(sockA2.connected).toBe(false);
    expect(capSock.connected).toBe(false);

    // Passive receive-only socket disconnects automatically when short-lived token expires
    const shortToken = jwt.sign(
      { sub: riderA.id, sid: (await seedUser(riderAId, "Rider A", "a@motosync.app")).sid },
      {
        secret: process.env.RIDER_JWT_SECRET,
        issuer: "motosync",
        audience: "rider-api",
        algorithm: "HS256",
        expiresIn: "1s",
      },
    );
    const passiveSock: Socket = io(`${s1.base}/live`, {
      auth: { token: shortToken },
      transports: ["websocket"],
    });
    await new Promise<void>((r) => passiveSock.on("connect", () => r()));
    const passiveRevoked = new Promise<any>((r) => passiveSock.on("access_revoked", r));
    await passiveRevoked;
    await new Promise((r) => setTimeout(r, 100));
    expect(passiveSock.connected).toBe(false);

    await s1.app.close();
  }, 20_000);
});
