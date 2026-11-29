import { JwtService } from "@nestjs/jwt";
import { PrismaClient } from "@prisma/client";
import { fork, ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { io, type Socket } from "socket.io-client";

describe("Batch 1B production process acceptance", () => {
  jest.setTimeout(45000);
  let db: PrismaClient;
  const children = new Set<ChildProcess>();
  const clients = new Set<Socket>();
  function connect(url: string, options: Parameters<typeof io>[1]) {
    const socket = io(url, { ...options, reconnection: false });
    clients.add(socket);
    return socket;
  }
  const jwt = new JwtService({});

  const captainId = "11111111-1111-4111-8111-111111111111";
  const riderAId = "22222222-2222-4222-8222-222222222222";
  const riderBId = "33333333-3333-4333-8333-333333333333";
  const outsiderId = "44444444-4444-4444-8444-444444444444";

  async function seedUser(id: string, name: string, email: string | null, isGuest = false) {
    const sid = randomUUID();
    await db.$executeRawUnsafe(
      `insert into public.profiles (id, handle, full_name, is_rider, status) values ($1::uuid, $2, $3, true, 'active') on conflict (id) do nothing`,
      id, `${name.toLowerCase().replace(/\s+/g, "_")}_${id.slice(0, 4)}`, name,
    );
    await db.$executeRawUnsafe(
      `insert into rider_auth.accounts (id, email, name, is_guest) values ($1::uuid, $2, $3, $4) on conflict (id) do nothing`,
      id, email, name, isGuest,
    );
    const digest = randomUUID();
    await db.$executeRawUnsafe(
      `insert into rider_auth.sessions (id, account_id, digest, expires_at) values ($1::uuid, $2::uuid, $3, now() + interval '1 day')`,
      sid, id, digest,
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

  async function stop(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, "exit");
    child.kill();
    await closed;
  }

  async function bootRealApp() {
    const child = fork(resolve("dist/src/main.js"), [], {
      env: { ...process.env, PORT: "0", API_PREFIX: "api/v1" },
      execArgv: [], stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    children.add(child);
    const port = await new Promise<number>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("Production bootstrap timed out")), 20000);
      child.once("exit", (code) => { clearTimeout(timer); fail(new Error("Backend exited " + code)); });
      child.once("error", (err) => { clearTimeout(timer); fail(err); });
      child.once("message", (msg: { listeningPort: number }) => {
        clearTimeout(timer);
        ok(msg.listeningPort);
      });
    });
    const origin = "http://127.0.0.1:" + port;
    return { base: origin + "/api/v1", origin, app: { close: () => stop(child) } };
  }

  beforeAll(async () => {
    if (process.env.BATCH1B_GATE !== "local" ||
        !["localhost", "127.0.0.1"].includes(new URL(process.env.DATABASE_URL!).hostname))
      throw new Error("Use npm run test:batch1b to create a disposable database.");
    db = new PrismaClient();
    const migrations = await db.$queryRawUnsafe<{ version: string }[]>("select version from supabase_migrations.schema_migrations order by version");
    expect(migrations.map(m => m.version).join(",")).toBe(process.env.BATCH1B_VERSIONS);
    await db.$queryRawUnsafe("select postgis_version()");
  });
  afterEach(async () => {
    for (const client of clients) client.disconnect();
    clients.clear();
    await Promise.all([...children].map(stop));
    children.clear();
  });
  afterAll(async () => { await db?.$disconnect(); });

  it("rejects forged join fields and terminal status edits through production validation", async () => {
    const captain = await seedUser(randomUUID(), "Owner", randomUUID() + "@example.test");
    const server = await bootRealApp();
    const rideId = randomUUID();
    await db.$executeRawUnsafe("insert into public.rides(id,captain_id,title,route_summary,distance_label,start_time,meetup_label,status) values ($1::uuid,$2::uuid,'Finished','Loop','0 km',now(),'Gate','completed')", rideId, captain.id);
    for (const [path, method, body] of [
      [`rides/${rideId}`, "PATCH", { status: "upcoming" }],
      [`rides/${rideId}/join`, "POST", { userId: randomUUID(), role: "Road Captain" }],
      ["packs/join", "POST", { code: "invalid", userId: randomUUID() }],
    ] as const) {
      const response = await fetch(`${server.base}/${path}`, {
        method, headers: { authorization: `Bearer ${captain.token}`, "content-type": "application/json" }, body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
    const rows = await db.$queryRawUnsafe<{status: string}[]>("select status from public.rides where id=$1::uuid", rideId);
    expect(rows[0].status).toBe("completed");
  });

  it("denies guest ride, expense and garage writes with real authentication", async () => {
    const guest = await seedUser(randomUUID(), "Guest", null, true);
    const server = await bootRealApp();
    for (const [path, method] of [["rides", "POST"], ["expenses", "POST"], ["garage/bikes", "POST"], [`garage/bikes/${randomUUID()}`, "PATCH"]]) {
      const response = await fetch(`${server.base}/${path}`, {
        method, headers: { authorization: `Bearer ${guest.token}`, "content-type": "application/json" }, body: "{}",
      });
      expect(response.status).toBe(403);
    }
  });

  it("removes passive sockets on two processes after database session revocation", async () => {
    const rider = await seedUser(randomUUID(), "Passive", randomUUID() + "@example.test");
    const servers = await Promise.all([bootRealApp(), bootRealApp()]);
    const sockets = servers.map(server => connect(`${server.origin}/live`, {
      auth: { token: rider.token }, transports: ["websocket"],
    }));
    await Promise.all(sockets.map(socket => new Promise<void>(resolve => socket.once("connect", () => resolve()))));
    const disconnected = sockets.map(socket => new Promise<void>(resolve => socket.once("disconnect", () => resolve())));
    const started = Date.now();
    await db.$executeRawUnsafe("delete from rider_auth.sessions where id=$1::uuid", rider.sid);
    await Promise.all(disconnected);
    expect(Date.now() - started).toBeLessThanOrEqual(15000);
    expect(sockets.every(socket => !socket.connected)).toBe(true);
  });

  it("verifies real LiveGateway wiring in AppModule and invite redemption across full server restart", async () => {
    const captain = await seedUser(captainId, "Captain", "cap@motosync.app");
    const riderA = await seedUser(riderAId, "Rider A", "a@motosync.app");

    // Server 1 boots and creates a ride + invite
    const s1 = await bootRealApp();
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
    await db.$executeRawUnsafe(
      `insert into public.rides (id, captain_id, title, route_summary, distance_label, distance_km, start_time, meetup_label, visibility, status, max_riders)
       values ($1::uuid, $2::uuid, 'Last Seat Race', 'Loop', '50 km', 50, now() + interval '1 hour', 'Gate', 'public', 'upcoming', 2)`,
      rideId, captain.id,
    );
    await db.$executeRawUnsafe(
      `insert into public.ride_participants (ride_id, user_id, rsvp_status, formation_role, live_active)
       values ($1::uuid, $2::uuid, 'going', 'Road Captain', false)`,
      rideId, captain.id,
    );

    const [resA, resB] = await Promise.all([
      fetch(`${s1.base}/rides/${rideId}/join`, {
        method: "POST",
        headers: { authorization: `Bearer ${riderA.token}` },
      }),
      fetch(`${s2.base}/rides/${rideId}/rsvp`, {
        body: JSON.stringify({ status: "going" }),
        method: "POST",
        headers: { authorization: `Bearer ${riderB.token}`, "content-type": "application/json" },
      }),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([201, 400]);

    const countRes = await db.$queryRawUnsafe<{cnt: number}[]>(
      `select count(*)::int as cnt from public.ride_participants where ride_id = $1::uuid and rsvp_status = 'going'`,
      rideId,
    );
    expect(countRes[0].cnt).toBe(2);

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

    await db.$executeRawUnsafe(
      `insert into public.rides (id, captain_id, title, route_summary, distance_label, distance_km, start_time, meetup_label, visibility, status, max_riders)
       values ($1::uuid, $2::uuid, 'Expense Ride', 'Loop', '40 km', 40, now() + interval '1 hour', 'Gate', 'public', 'ongoing', 10)`,
      rideId, captain.id,
    );
    await db.$executeRawUnsafe(
      `insert into public.ride_participants (ride_id, user_id, rsvp_status, formation_role, live_active)
       values ($1::uuid, $2::uuid, 'going', 'Road Captain', true),
              ($1::uuid, $3::uuid, 'going', 'Pack Member', true)`,
      rideId, captain.id, riderA.id,
    );
    await db.$executeRawUnsafe(
      `insert into public.ride_expenses (id, ride_id, paid_by_user_id, title, amount, currency, line_items)
       values ($1::uuid, $2::uuid, $3::uuid, 'Fuel', 600, 'INR', $4::jsonb)`,
      
        expenseId,
        rideId,
        captain.id,
        JSON.stringify({ category: "Fuel", settledBy: [], splits: { [riderA.id]: 300 } }),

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
    const rideId = randomUUID();

    await db.$executeRawUnsafe(
      `insert into public.rides (id, captain_id, title, route_summary, distance_label, distance_km, start_time, meetup_label, visibility, status, max_riders)
       values ($1::uuid, $2::uuid, 'Live Socket Ride', 'Hills', '80 km', 80, now() + interval '1 hour', 'Shell', 'public', 'upcoming', 10)`,
      rideId, captain.id,
    );
    // Rider B only RSVP'd ('going', live_active = false)
    await db.$executeRawUnsafe(
      `insert into public.ride_participants (ride_id, user_id, rsvp_status, formation_role, live_active)
       values ($1::uuid, $2::uuid, 'going', 'Road Captain', false),
              ($1::uuid, $3::uuid, 'going', 'Pack Member', false),
              ($1::uuid, $4::uuid, 'going', 'Pack Member', false)`,
      rideId, captain.id, riderA.id, riderB.id,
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

    const sockB: Socket = connect(`${s1.origin}/live`, {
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

    const capSock: Socket = connect(`${s1.origin}/live`, {
      auth: { token: captain.token },
      transports: ["websocket"],
    });
    const sockA1: Socket = connect(`${s1.origin}/live`, {
      auth: { token: riderA.token },
      transports: ["websocket"],
    });
    const sockA2: Socket = connect(`${s1.origin}/live`, {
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

    const leftEvents: any[] = [];
    capSock.on("rider_left", (p) => leftEvents.push(p));

    // Disconnecting sockA1 keeps Rider A's presence alive (no rider_left emitted)
    sockA1.disconnect();
    await new Promise((r) => setTimeout(r, 150));
    expect(leftEvents.filter((e) => e.riderId === riderA.id)).toHaveLength(0);

    // Ending/cancelling the ride revokes & disconnects sockA2 and capSock
    const revokedPromise = new Promise<any>((r) => sockA2.on("access_revoked", r));
    const cancelRes = await fetch(`${s1.base}/rides/${rideId}/cancel`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${captain.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(cancelRes.status).toBe(201);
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
    const passiveSock: Socket = connect(`${s1.origin}/live`, {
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
