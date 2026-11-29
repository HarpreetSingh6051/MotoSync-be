import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  NotFoundException,
  Param,
  Patch,
  Post,
  UseGuards,
} from "@nestjs/common";
import { RegisteredRiderGuard } from "../../rider-auth/registered-rider.guard";
import { Prisma } from "@prisma/client";
import { randomUUID } from "crypto";
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import { RiderAuthService } from "../../rider-auth/service";
import { RiderReads } from "../../rider-auth/reads";
import { SupabaseService } from "../../supabase/supabase.service";

export interface GarageBike {
  id: string;
  make: string;
  model: string;
  year: number;
  color: string;
  plate: string;
  photoUrl: string | null;
  isPrimary: boolean;
}

export interface RiderPreferences {
  soundEnabled: boolean;
  soundVolume: number;
  hapticsEnabled: boolean;
  units: "km" | "mi";
  mapStyle: "dark" | "satellite";
  notificationsEnabled: boolean;
}

export interface RiderBadge {
  id: string;
  label: string;
  unlocked: boolean;
  description: string;
}

const DEFAULT_PREFERENCES: RiderPreferences = {
  soundEnabled: false,
  soundVolume: 0.25,
  hapticsEnabled: true,
  units: "km",
  mapStyle: "dark",
  notificationsEnabled: true,
};

class UpdateProfileDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  fullName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  city?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  avatarUrl?: string;
}

class UpdatePreferencesDto {
  @IsOptional()
  @IsBoolean()
  soundEnabled?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  soundVolume?: number;

  @IsOptional()
  @IsBoolean()
  hapticsEnabled?: boolean;

  @IsOptional()
  @IsIn(["km", "mi"])
  units?: "km" | "mi";

  @IsOptional()
  @IsIn(["dark", "satellite"])
  mapStyle?: "dark" | "satellite";

  @IsOptional()
  @IsBoolean()
  notificationsEnabled?: boolean;
}

class CreateBikeDto {
  @IsString()
  @MaxLength(60)
  make!: string;

  @IsString()
  @MaxLength(60)
  model!: string;

  @IsInt()
  @Min(1950)
  @Max(2035)
  year!: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  color?: string;

  @IsOptional()
  @IsString()
  @MaxLength(24)
  plate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  photoUrl?: string;

  @IsOptional()
  @IsBoolean()
  isPrimary?: boolean;
}

class UpdateBikeDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  make?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  model?: string;

  @IsOptional()
  @IsInt()
  @Min(1950)
  @Max(2035)
  year?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  color?: string;

  @IsOptional()
  @IsString()
  @MaxLength(24)
  plate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  photoUrl?: string;
}

@Controller()
export class RiderProfileController {
  private readonly bikeCache = new Map<string, GarageBike[]>();
  private readonly prefCache = new Map<string, RiderPreferences>();

  constructor(
    private readonly authService: RiderAuthService,
    private readonly reads: RiderReads,
    private readonly db: SupabaseService,
  ) {}

  private async loadUserMeta(userId: string) {
    const admin = this.db.getAdminClient();
    const [{ data: profile }, authUserRes] = await Promise.all([
      admin
        .from("profiles")
        .select("id,full_name,avatar_url,city,primary_bike,selected_exhaust_sound,status")
        .eq("id", userId)
        .maybeSingle(),
      admin.auth.admin.getUserById(userId).catch(() => ({ data: { user: null } })),
    ]);

    const authUser = authUserRes?.data?.user ?? null;
    const meta = (authUser?.user_metadata ?? {}) as Record<string, any>;

    let bikes: GarageBike[] =
      this.bikeCache.get(userId) ??
      (Array.isArray(meta.garage_bikes) ? meta.garage_bikes : []);

    if (!bikes.length && profile?.primary_bike) {
      const parts = String(profile.primary_bike).trim().split(" ");
      bikes = [
        {
          id: "primary-default",
          make: parts[0] || "Moto",
          model: parts.slice(1).join(" ") || "650",
          year: 2024,
          color: "Stealth Black",
          plate: "KA-01-MS-01",
          photoUrl: null,
          isPrimary: true,
        },
      ];
    }

    const prefs: RiderPreferences = {
      ...DEFAULT_PREFERENCES,
      ...(typeof meta.preferences === "object" && meta.preferences ? meta.preferences : {}),
      ...(this.prefCache.get(userId) ?? {}),
    };

    this.bikeCache.set(userId, bikes);
    this.prefCache.set(userId, prefs);

    return {
      profile,
      authUser,
      bikes,
      prefs,
    };
  }

  private async persistUserMeta(
    userId: string,
    bikes: GarageBike[],
    prefs: RiderPreferences,
  ) {
    this.bikeCache.set(userId, bikes);
    this.prefCache.set(userId, prefs);

    const admin = this.db.getAdminClient();
    const primary = bikes.find((b) => b.isPrimary) ?? bikes[0];
    await Promise.allSettled([
      admin
        .from("profiles")
        .update({
          primary_bike: primary ? `${primary.make} ${primary.model}` : null,
          selected_exhaust_sound: prefs.soundEnabled ? "inline4" : "off",
        })
        .eq("id", userId),
      admin.auth.admin.updateUserById(userId, {
        user_metadata: {
          garage_bikes: bikes,
          preferences: prefs,
        },
      }),
    ]);
  }

  private async computeStats(userId: string) {
    const rows = await this.reads.list(
      userId,
      Prisma.sql`
        select
          r.id,
          r.status,
          r.start_time as "startTime",
          r.end_time as "endTime"
        from public.rides r
        left join public.ride_participants rp
          on rp.ride_id = r.id and rp.user_id = ${userId}::uuid
        where r.captain_id = ${userId}::uuid or rp.rsvp_status = 'going'
      `,
    );
    const list = Array.isArray(rows) ? rows : [];
    const ridesCount = list.length;
    const completedCount = list.filter((r: any) => r.status === "completed").length;
    const totalHours = Math.max(completedCount * 2, ridesCount > 0 ? ridesCount : 0);
    const totalKm = completedCount * 115 + (ridesCount - completedCount) * 45;
    const riderLevel =
      totalKm >= 1000
        ? "Road Legend"
        : ridesCount >= 5
          ? "Pack Captain"
          : ridesCount >= 1
            ? "Active Rider"
            : "Rookie";

    return {
      ridesCount,
      completedCount,
      totalKm,
      totalHours,
      riderLevel,
    };
  }

  @Get("users/me")
  async getMe(@Headers("authorization") auth: string) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const [{ profile, authUser, bikes, prefs }, stats] = await Promise.all([
      this.loadUserMeta(userId),
      this.computeStats(userId),
    ]);

    const isGuest =
      Boolean(authUser?.is_anonymous) ||
      !authUser?.email ||
      String(authUser?.email).endsWith("@guest.motosync.local");

    const badges: RiderBadge[] = [
      {
        id: "license_verified",
        label: "License Verified",
        unlocked: !isGuest,
        description: "Verified rider account",
      },
      {
        id: "helmet_certified",
        label: "Helmet Certified",
        unlocked: true,
        description: "Safety gear pledge active",
      },
      {
        id: "first_ride",
        label: "First Ride",
        unlocked: stats.ridesCount >= 1,
        description: "Joined or led your first pack ride",
      },
      {
        id: "1000_km",
        label: "1000 km",
        unlocked: stats.totalKm >= 1000,
        description: "Logged 1,000+ km with MotoSync",
      },
    ];

    return {
      id: userId,
      fullName: profile?.full_name || authUser?.user_metadata?.full_name || "Rider",
      email: authUser?.email ?? null,
      avatarUrl: profile?.avatar_url ?? null,
      city: profile?.city ?? null,
      isGuest,
      riderLevel: stats.riderLevel,
      stats,
      bikes,
      primaryBike: bikes.find((b) => b.isPrimary) ?? bikes[0] ?? null,
      badges,
      preferences: prefs,
    };
  }

  @Patch("users/me")
  async updateMe(
    @Headers("authorization") auth: string,
    @Body() dto: UpdateProfileDto,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const updates: Record<string, unknown> = {};
    if (dto.fullName !== undefined) updates.full_name = dto.fullName.trim();
    if (dto.city !== undefined) updates.city = dto.city.trim() || null;
    if (dto.avatarUrl !== undefined) updates.avatar_url = dto.avatarUrl.trim() || null;

    if (Object.keys(updates).length > 0) {
      const { error } = await this.db
        .getAdminClient()
        .from("profiles")
        .update(updates)
        .eq("id", userId);
      if (error) throw new BadRequestException(error.message);
    }

    return this.getMe(auth);
  }

  @Delete("users/me")
  async deleteMe(@Headers("authorization") auth: string) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const admin = this.db.getAdminClient();
    await admin
      .from("profiles")
      .update({ status: "deleted", full_name: "Deleted Rider", avatar_url: null })
      .eq("id", userId);
    this.bikeCache.delete(userId);
    this.prefCache.delete(userId);
    return { deleted: true };
  }

  @Get("users/me/stats")
  async getStats(@Headers("authorization") auth: string) {
    const session = await this.authService.identity(auth);
    return this.computeStats(session.accountId);
  }

  @Patch("users/me/preferences")
  async updatePreferences(
    @Headers("authorization") auth: string,
    @Body() dto: UpdatePreferencesDto,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const { bikes, prefs } = await this.loadUserMeta(userId);
    const nextPrefs: RiderPreferences = {
      ...prefs,
      ...(dto.soundEnabled !== undefined ? { soundEnabled: dto.soundEnabled } : {}),
      ...(dto.soundVolume !== undefined ? { soundVolume: dto.soundVolume } : {}),
      ...(dto.hapticsEnabled !== undefined ? { hapticsEnabled: dto.hapticsEnabled } : {}),
      ...(dto.units !== undefined ? { units: dto.units } : {}),
      ...(dto.mapStyle !== undefined ? { mapStyle: dto.mapStyle } : {}),
      ...(dto.notificationsEnabled !== undefined
        ? { notificationsEnabled: dto.notificationsEnabled }
        : {}),
    };
    await this.persistUserMeta(userId, bikes, nextPrefs);
    return nextPrefs;
  }

  @Get("garage/bikes")
  async listBikes(@Headers("authorization") auth: string) {
    const session = await this.authService.identity(auth);
    const { bikes } = await this.loadUserMeta(session.accountId);
    return { bikes };
  }

  @UseGuards(RegisteredRiderGuard)
  @Post("garage/bikes")
  async addBike(
    @Headers("authorization") auth: string,
    @Body() dto: CreateBikeDto,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const { bikes, prefs } = await this.loadUserMeta(userId);
    const makePrimary = dto.isPrimary ?? bikes.length === 0;
    const nextBikes: GarageBike[] = [
      ...(makePrimary ? bikes.map((b) => ({ ...b, isPrimary: false })) : bikes),
      {
        id: randomUUID(),
        make: dto.make.trim(),
        model: dto.model.trim(),
        year: dto.year,
        color: dto.color?.trim() || "Matte Black",
        plate: dto.plate?.trim() || "",
        photoUrl: dto.photoUrl?.trim() || null,
        isPrimary: makePrimary,
      },
    ];
    await this.persistUserMeta(userId, nextBikes, prefs);
    return { bike: nextBikes[nextBikes.length - 1], bikes: nextBikes };
  }

  @UseGuards(RegisteredRiderGuard)
  @Patch("garage/bikes/:id")
  async updateBike(
    @Headers("authorization") auth: string,
    @Param("id") bikeId: string,
    @Body() dto: UpdateBikeDto,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const { bikes, prefs } = await this.loadUserMeta(userId);
    const idx = bikes.findIndex((b) => b.id === bikeId);
    if (idx === -1) throw new NotFoundException("Bike not found");

    const updated: GarageBike = {
      ...bikes[idx],
      ...(dto.make !== undefined ? { make: dto.make.trim() } : {}),
      ...(dto.model !== undefined ? { model: dto.model.trim() } : {}),
      ...(dto.year !== undefined ? { year: dto.year } : {}),
      ...(dto.color !== undefined ? { color: dto.color.trim() } : {}),
      ...(dto.plate !== undefined ? { plate: dto.plate.trim() } : {}),
      ...(dto.photoUrl !== undefined ? { photoUrl: dto.photoUrl.trim() || null } : {}),
    };
    const nextBikes = [...bikes];
    nextBikes[idx] = updated;
    await this.persistUserMeta(userId, nextBikes, prefs);
    return { bike: updated, bikes: nextBikes };
  }

  @UseGuards(RegisteredRiderGuard)
  @Delete("garage/bikes/:id")
  async deleteBike(
    @Headers("authorization") auth: string,
    @Param("id") bikeId: string,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const { bikes, prefs } = await this.loadUserMeta(userId);
    const filtered = bikes.filter((b) => b.id !== bikeId);
    if (filtered.length === bikes.length) {
      throw new NotFoundException("Bike not found");
    }
    if (filtered.length > 0 && !filtered.some((b) => b.isPrimary)) {
      filtered[0] = { ...filtered[0], isPrimary: true };
    }
    await this.persistUserMeta(userId, filtered, prefs);
    return { bikes: filtered };
  }

  @UseGuards(RegisteredRiderGuard)
  @Post("garage/bikes/:id/primary")
  async setPrimaryBike(
    @Headers("authorization") auth: string,
    @Param("id") bikeId: string,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const { bikes, prefs } = await this.loadUserMeta(userId);
    if (!bikes.some((b) => b.id === bikeId)) {
      throw new NotFoundException("Bike not found");
    }
    const nextBikes = bikes.map((b) => ({
      ...b,
      isPrimary: b.id === bikeId,
    }));
    await this.persistUserMeta(userId, nextBikes, prefs);
    return { bikes: nextBikes };
  }
}
