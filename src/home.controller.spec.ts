import { INestApplication, UnauthorizedException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { HomeController } from "./home.controller";
import { RiderAuthService } from "./rider-auth/service";
import { RiderReads } from "./rider-auth/reads";
import { SupabaseService } from "./supabase/supabase.service";

jest.mock("@supabase/supabase-js", () => ({
  createClient: jest.fn(() => ({})),
}));

describe("HomeController", () => {
  let app: INestApplication;
  let base: string;
  let mockAggregateRow: Record<string, any> | null;
  let mockProfileRow: Record<string, any> | null;
  let mockIsGuest = false;

  const actor = "11111111-1111-4111-8111-111111111111";

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [HomeController],
      providers: [
        {
          provide: RiderAuthService,
          useValue: {
            identity: async (header?: string) => {
              if (header !== "Bearer valid") throw new UnauthorizedException();
              return {
                accountId: actor,
                account: { id: actor, name: "Harpreet", isGuest: mockIsGuest },
              };
            },
          },
        },
        {
          provide: RiderReads,
          useValue: {
            list: async () => (mockAggregateRow ? [mockAggregateRow] : []),
          },
        },
        {
          provide: SupabaseService,
          useValue: {
            getAdminClient: () => ({
              from: () => ({
                select() {
                  return this;
                },
                eq() {
                  return this;
                },
                maybeSingle: async () => ({
                  data: mockProfileRow,
                  error: null,
                }),
              }),
            }),
          },
        },
      ],
    }).compile();

    app = module.createNestApplication();
    await app.listen(0, "127.0.0.1");
    base = await app.getUrl();
  });

  beforeEach(() => {
    mockIsGuest = false;
    mockProfileRow = {
      id: actor,
      full_name: "Harpreet Singh",
      avatar_url: null,
      primary_bike: "Royal Enfield Himalayan 450",
    };
    mockAggregateRow = null;
  });

  afterAll(async () => {
    await app.close();
  });

  it("rejects unauthenticated requests", async () => {
    const res = await fetch(`${base}/home`);
    expect(res.status).toBe(401);
  });

  it("returns clean empty defaults when rider has no rides yet", async () => {
    mockIsGuest = true;
    mockProfileRow = {
      id: actor,
      full_name: "Guest rider",
      avatar_url: null,
      primary_bike: null,
    };
    mockAggregateRow = {
      next_ride: null,
      active_pack: null,
      hazards: [],
      pending_settlements: { count: 0, totalAmount: 0, currency: "INR" },
    };

    const res = await fetch(`${base}/home`, {
      headers: { Authorization: "Bearer valid" },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.profile).toEqual({
      id: actor,
      name: "Guest rider",
      avatarUrl: null,
      primaryBike: null,
      isGuest: true,
    });
    expect(data.nextRide).toBeNull();
    expect(data.activePack).toEqual({
      rideId: null,
      rideTitle: null,
      liveRiderCount: 0,
    });
    expect(data.hazards).toEqual([]);
    expect(data.pendingSettlements).toEqual({
      count: 0,
      totalAmount: 0,
      currency: "INR",
    });
  });

  it("aggregates next ride, active pack, hazards, and pending settlements", async () => {
    mockAggregateRow = {
      next_ride: {
        id: "ride-1",
        title: "Nandi Dawn Run",
        startTime: "2026-12-01T05:30:00.000Z",
        meetupLabel: "Hebbal Flyover Shell",
        routeSummary: "Bengaluru to Nandi Hills",
        distanceLabel: "130 km",
        status: "upcoming",
        riders: [{ id: actor, name: "Harpreet Singh", avatarUrl: null }],
        totalRiders: 1,
      },
      active_pack: {
        rideId: "ride-1",
        rideTitle: "Nandi Dawn Run",
        liveRiderCount: 4,
      },
      hazards: [
        {
          id: "ping-1",
          rideId: "ride-1",
          rideTitle: "Nandi Dawn Run",
          reporterName: "Aman",
          createdAt: "2026-11-29T06:00:00.000Z",
        },
      ],
      pending_settlements: {
        count: 2,
        totalAmount: 650,
        currency: "INR",
      },
    };

    const res = await fetch(`${base}/home`, {
      headers: { Authorization: "Bearer valid" },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.nextRide.title).toBe("Nandi Dawn Run");
    expect(data.activePack.liveRiderCount).toBe(4);
    expect(data.hazards).toHaveLength(1);
    expect(data.pendingSettlements.totalAmount).toBe(650);
  });
});
