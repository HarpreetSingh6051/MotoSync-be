import {
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PacksController } from "./packs.controller";
import { RiderAuthService } from "./rider-auth/service";
import { RiderReads } from "./rider-auth/reads";
import { InviteService } from "./rider-auth/invite.service";
import { SupabaseService } from "./supabase/supabase.service";
import { LiveGateway } from "./live.gateway";

jest.mock("@supabase/supabase-js", () => ({
  createClient: jest.fn(() => ({})),
}));

describe("PacksController", () => {
  let app: INestApplication;
  let base: string;
  let readCalls: any[][];
  let broadcastMock: jest.Mock;
  const actor = "11111111-1111-4111-8111-111111111111";
  const rideId = "22222222-2222-4222-8222-222222222222";

  beforeAll(async () => {
    readCalls = [];
    broadcastMock = jest.fn();

    const module = await Test.createTestingModule({
      controllers: [PacksController],
      providers: [
        {
          provide: RiderAuthService,
          useValue: {
            identity: async (header?: string) => {
              if (header !== "Bearer valid") throw new UnauthorizedException();
              return {
                accountId: actor,
                account: { id: actor, name: "Harpreet", isGuest: false },
              };
            },
          },
        },
        {
          provide: InviteService,
          useValue: {
            assertRateLimit: jest.fn(),
            resolveInvite: jest.fn(),
            joinRideAtomically: jest.fn(),
          },
        },
        {
          provide: RiderReads,
          useValue: {
            list: async () => readCalls.shift() ?? [],
          },
        },
        {
          provide: SupabaseService,
          useValue: {
            getAdminClient: () => ({
              from: () => ({
                insert: () => ({
                  select: () => ({
                    single: async () => ({
                      data: {
                        id: "33333333-3333-4333-8333-333333333333",
                        ride_id: rideId,
                        created_at: "2026-11-29T08:00:00.000Z",
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          },
        },
        {
          provide: LiveGateway,
          useValue: {
            getLiveRiders: () => [
              {
                id: actor,
                name: "Harpreet",
                lat: 12.9716,
                lng: 77.5946,
                heading: 45,
                speedKmh: 78,
                battery: 91,
                lastSeenAt: "2026-11-29T08:00:00.000Z",
              },
            ],
            broadcastHazard: broadcastMock,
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
    readCalls = [];
    broadcastMock.mockClear();
  });

  afterAll(async () => {
    await app.close();
  });

  it("rejects unauthenticated requests", async () => {
    expect((await fetch(`${base}/packs/active`)).status).toBe(401);
  });

  it("returns null pack when rider has no active pack", async () => {
    readCalls = [[]];
    const res = await fetch(`${base}/packs/active`, {
      headers: { Authorization: "Bearer valid" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pack: null });
  });

  it("returns merged pack state with route polyline and live riders", async () => {
    readCalls = [
      [
        {
          id: rideId,
          title: "Nandi Dawn Run",
          status: "ongoing",
          meetup_label: "Hebbal Shell",
          captain_id: actor,
          waypoints: [{ lat: 13.1, lng: 77.6 }],
          meetup_lat: 12.97,
          meetup_lng: 77.59,
          dest_lat: 13.37,
          dest_lng: 77.68,
        },
      ],
      [
        {
          id: actor,
          name: "Harpreet",
          avatar_url: null,
          primary_bike: "Himalayan 450",
          role: "Road Captain",
          live_active: true,
          speed_kmh: 60,
          last_seen_at: "2026-11-29T07:59:00.000Z",
          lat: 12.97,
          lng: 77.59,
        },
      ],
      [],
    ];

    const res = await fetch(`${base}/packs/${rideId}`, {
      headers: { Authorization: "Bearer valid" },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.pack.isCaptain).toBe(true);
    expect(body.pack.routePolyline).toHaveLength(3);
    expect(body.pack.riders[0].speedKmh).toBe(78);
    expect(body.pack.riders[0].battery).toBe(91);
  });

  it("creates and broadcasts a hazard via POST /hazards", async () => {
    readCalls = [[{ id: rideId }]];
    const res = await fetch(`${base}/hazards`, {
      method: "POST",
      headers: {
        Authorization: "Bearer valid",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        rideId,
        type: "pothole",
        lat: 12.97,
        lng: 77.59,
      }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.type).toBe("pothole");
    expect(broadcastMock).toHaveBeenCalledWith(rideId, expect.objectContaining({ type: "pothole" }));
  });
});
