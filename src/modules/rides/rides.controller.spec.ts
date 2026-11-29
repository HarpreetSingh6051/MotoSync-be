import {
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { RidesController } from "./rides.controller";
import { RidesService } from "./rides.service";
import { RiderAuthService } from "../../rider-auth/service";
import { RiderReads } from "../../rider-auth/reads";
import { RiderDatabase } from "../../rider-auth/database";
import { InviteService } from "../../rider-auth/invite.service";
import { LiveGateway } from "../../live.gateway";
import { SupabaseService } from "../../supabase/supabase.service";

jest.mock("@supabase/supabase-js", () => ({
  createClient: jest.fn(() => ({})),
}));

describe("RidesController", () => {
  let app: INestApplication;
  let base: string;
  let readRows: any[];
  const actor = "11111111-1111-4111-8111-111111111111";
  const rideId = "22222222-2222-4222-8222-222222222222";
  const shareToken = "33333333-3333-4333-8333-333333333333";

  beforeAll(async () => {
    readRows = [];
    const module = await Test.createTestingModule({
      controllers: [RidesController],
      providers: [
        { provide: RidesService, useValue: { findOne: jest.fn(), join: jest.fn() } },
        { provide: RiderDatabase, useValue: { $executeRaw: jest.fn(), $queryRaw: jest.fn(), $transaction: jest.fn() } },
        {
          provide: InviteService,
          useValue: {
            createInvite: jest.fn().mockResolvedValue({
              id: "inv-1",
              rideId,
              secret: shareToken,
              shortCode: "ABC23456",
              expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            }),
            revokeInvitesForRide: jest.fn(),
            assertRateLimit: jest.fn(),
            resolveInvite: jest.fn(),
            joinRideAtomically: jest.fn(),
          },
        },
        { provide: LiveGateway, useValue: { revokePackAccess: jest.fn() } },
        {
          provide: RiderAuthService,
          useValue: {
            identity: async (header?: string) => {
              if (header !== "Bearer valid") throw new UnauthorizedException();
              return { accountId: actor };
            },
          },
        },
        {
          provide: RiderReads,
          useValue: {
            list: async () => readRows,
          },
        },
        {
          provide: SupabaseService,
          useValue: {
            getAdminClient: () => ({
              from: (table: string) => {
                if (table === "rides") {
                  return {
                    insert: () => ({
                      select: () => ({
                        single: async () => ({
                          data: {
                            id: rideId,
                            title: "Nandi Dawn Run",
                            route_summary: "Hebbal -> Nandi",
                            distance_label: "62 km",
                            start_time: "2026-12-01T05:30:00.000Z",
                            meetup_label: "Hebbal Shell",
                            status: "upcoming",
                            visibility: "group_only",
                            max_riders: 12,
                            share_token: shareToken,
                          },
                          error: null,
                        }),
                      }),
                    }),
                  };
                }
                return {
                  upsert: async () => ({ error: null }),
                };
              },
            }),
          },
        },
      ],
    }).compile();

    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.listen(0, "127.0.0.1");
    base = await app.getUrl();
  });

  beforeEach(() => {
    readRows = [];
  });

  afterAll(async () => {
    await app.close();
  });

  it("rejects unauthenticated GET /rides", async () => {
    expect((await fetch(`${base}/rides?status=upcoming`)).status).toBe(401);
  });

  it("lists upcoming rides cleanly", async () => {
    readRows = [
      {
        id: rideId,
        title: "Nandi Dawn Run",
        status: "upcoming",
        riders: [{ id: actor, name: "Harpreet", avatarUrl: null }],
        totalRiders: 1,
      },
    ];
    const res = await fetch(`${base}/rides?status=upcoming`, {
      headers: { Authorization: "Bearer valid" },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toHaveLength(1);
    expect(data[0].title).toBe("Nandi Dawn Run");
  });

  it("creates a ride and returns invite code/url", async () => {
    const res = await fetch(`${base}/rides`, {
      method: "POST",
      headers: {
        Authorization: "Bearer valid",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: "Nandi Dawn Run",
        meetupLabel: "Hebbal Shell",
        startTime: "2026-12-01T05:30:00.000Z",
        startPoint: { lat: 13.0358, lng: 77.597, label: "Hebbal" },
        destinationPoint: { lat: 13.3702, lng: 77.6835, label: "Nandi Hills" },
        maxRiders: 12,
        privacy: "invite_only",
      }),
    });
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.shareToken).toBe(shareToken);
    expect(data.inviteUrl).toContain(shareToken);
  });

  it("returns invite metadata via POST /rides/:id/invite", async () => {
    readRows = [{ id: rideId, title: "Nandi Dawn Run", captain_id: actor, share_token: shareToken }];
    const res = await fetch(`${base}/rides/${rideId}/invite`, {
      method: "POST",
      headers: { Authorization: "Bearer valid" },
    });
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(typeof data.code).toBe("string");
  });
});
