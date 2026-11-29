import { validateReceipt, receiptLimits } from "./receipt-validation";
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  NotFoundException,
  Param,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { RegisteredRiderGuard } from "../../rider-auth/registered-rider.guard";
import { FileInterceptor } from "@nestjs/platform-express";
import { Prisma } from "@prisma/client";
import {
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from "class-validator";
import { RiderAuthService } from "../../rider-auth/service";
import { RiderReads } from "../../rider-auth/reads";
import { SupabaseService } from "../../supabase/supabase.service";
import { simplifyRideBalances } from "./debt-simplifier";

const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;
const ALLOWED_RECEIPT_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

interface UploadedReceiptFile {
  originalname?: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type ExpenseCategory =
  | "Fuel"
  | "Food"
  | "Toll"
  | "Stay"
  | "Repairs"
  | "Other";

export class CreateExpenseDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  title!: string;

  @IsNumber()
  @Min(1)
  amount!: number;

  @IsIn(["Fuel", "Food", "Toll", "Stay", "Repairs", "Other"])
  category!: ExpenseCategory;

  @IsOptional()
  @IsIn(["INR", "USD"])
  currency?: "INR" | "USD";
}

function parseMeta(lineItems: unknown): {
  category: ExpenseCategory;
  settledBy: string[];
  splits?: Record<string, number>;
} {
  if (
    lineItems &&
    typeof lineItems === "object" &&
    !Array.isArray(lineItems)
  ) {
    const obj = lineItems as Record<string, any>;
    const cat = obj.category as ExpenseCategory;
    const validCats: ExpenseCategory[] = [
      "Fuel",
      "Food",
      "Toll",
      "Stay",
      "Repairs",
      "Other",
    ];
    let splits: Record<string, number> | undefined;
    if (obj.splits && typeof obj.splits === "object" && !Array.isArray(obj.splits)) {
      const cleaned: Record<string, number> = {};
      for (const [k, v] of Object.entries(obj.splits as Record<string, unknown>)) {
        const num = Number(v);
        if (typeof k === "string" && k.length > 0 && Number.isFinite(num) && num > 0) {
          cleaned[k] = num;
        }
      }
      if (Object.keys(cleaned).length > 0) {
        splits = cleaned;
      }
    }
    return {
      category: validCats.includes(cat) ? cat : "Other",
      settledBy: Array.isArray(obj.settledBy)
        ? obj.settledBy.filter((x) => typeof x === "string")
        : [],
      splits,
    };
  }
  return { category: "Other", settledBy: [] };
}

@Controller()
export class ExpensesController {
  constructor(
    private readonly authService: RiderAuthService,
    private readonly reads: RiderReads,
    private readonly db: SupabaseService,
  ) {}

  private async resolveRide(userId: string, idParam: string) {
    if (idParam !== "active" && !UUID_RE.test(idParam)) {
      throw new BadRequestException("Invalid ride identifier");
    }
    const rows = await this.reads.list(
      userId,
      idParam === "active"
        ? Prisma.sql`
            select r.id, r.title
            from public.rides r
            left join public.ride_participants rp
              on rp.ride_id = r.id and rp.user_id = ${userId}::uuid
            where r.captain_id = ${userId}::uuid or rp.rsvp_status = 'going'
            order by case when r.status = 'ongoing' then 0 when r.status = 'upcoming' then 1 else 2 end, r.start_time desc, r.id
            limit 1
          `
        : Prisma.sql`
            select id, title from public.rides where id = ${idParam}::uuid limit 1
          `,
    );
    const ride = Array.isArray(rows)
      ? (rows[0] as { id: string; title: string } | undefined)
      : undefined;
    if (!ride) {
      if (idParam === "active") return null;
      throw new NotFoundException("Ride not found");
    }
    return ride;
  }

  @Get("rides/:id/expenses")
  async listExpenses(
    @Headers("authorization") auth: string,
    @Param("id") idParam: string,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const ride = await this.resolveRide(userId, idParam);
    if (!ride) {
      return { rideId: null, rideTitle: null, currency: "INR", expenses: [] };
    }

    const [rows, participantRows] = await Promise.all([
      this.reads.list(
        userId,
        Prisma.sql`
          select
            e.id,
            e.title,
            e.amount::float8 as amount,
            e.currency,
            e.per_rider_share::float8 as "perRiderShare",
            e.split_count as "splitCount",
            e.line_items as "lineItems",
            e.receipt_image_url as "receiptImageUrl",
            e.created_at as "createdAt",
            e.paid_by_user_id as "paidById",
            coalesce(p.full_name, 'Rider') as "payerName",
            p.avatar_url as "payerAvatarUrl"
          from public.ride_expenses e
          left join public.profiles p on p.id = e.paid_by_user_id
          where e.ride_id = ${ride.id}::uuid
          order by e.created_at desc, e.id
        `,
      ),
      this.reads.list(
        userId,
        Prisma.sql`
          select
            rp.user_id as id,
            coalesce(p.full_name, 'Rider') as name,
            p.avatar_url as "avatarUrl"
          from public.ride_participants rp
          left join public.profiles p on p.id = rp.user_id
          where rp.ride_id = ${ride.id}::uuid and rp.rsvp_status = 'going'
        `,
      ),
    ]);

    const expenses = await Promise.all((Array.isArray(rows) ? rows : []).map(async (r: any) => {
      const meta = parseMeta(r.lineItems);
      return {
        id: r.id as string,
        title: r.title as string,
        amount: Number(r.amount),
        currency: (r.currency as string) || "INR",
        perRiderShare: Number(r.perRiderShare),
        splitCount: Number(r.splitCount || 1),
        category: meta.category,
        settled: meta.settledBy.includes(userId),
        receiptImageUrl: await this.receiptLink(r.receiptImageUrl),
        paidById: r.paidById as string,
        payerName: r.payerName as string,
        payerAvatarUrl: (r.payerAvatarUrl as string | null) ?? null,
        createdAt: new Date(r.createdAt).toISOString(),
      };
    }));

    const participants = (Array.isArray(participantRows) ? participantRows : []).map(
      (p: any) => ({
        id: p.id as string,
        name: p.name as string,
        avatarUrl: (p.avatarUrl as string | null) ?? null,
      }),
    );

    return {
      rideId: ride.id,
      rideTitle: ride.title,
      currency: expenses[0]?.currency || "INR",
      expenses,
      participants,
    };
  }

  @Get("rides/:id/balances")
  async getBalances(
    @Headers("authorization") auth: string,
    @Param("id") idParam: string,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const ride = await this.resolveRide(userId, idParam);
    if (!ride) {
      return {
        rideId: null,
        rideTitle: null,
        currency: "INR",
        youOwe: 0,
        youAreOwed: 0,
        settlements: [],
      };
    }

    const [participantRows, expenseRows] = await Promise.all([
      this.reads.list(
        userId,
        Prisma.sql`
          select
            rp.user_id as id,
            coalesce(p.full_name, 'Rider') as name,
            p.avatar_url as "avatarUrl"
          from public.ride_participants rp
          left join public.profiles p on p.id = rp.user_id
          where rp.ride_id = ${ride.id}::uuid and rp.rsvp_status = 'going'
        `,
      ),
      this.reads.list(
        userId,
        Prisma.sql`
          select
            e.id,
            e.paid_by_user_id as "paidById",
            e.amount::float8 as amount,
            e.currency,
            e.line_items as "lineItems"
          from public.ride_expenses e
          where e.ride_id = ${ride.id}::uuid
        `,
      ),
    ]);

    const participants = (Array.isArray(participantRows) ? participantRows : []).map(
      (p: any) => ({
        id: p.id as string,
        name: p.name as string,
        avatarUrl: (p.avatarUrl as string | null) ?? null,
      }),
    );

    const participantIds = participants.map((p) => p.id);
    const expensesList = Array.isArray(expenseRows) ? expenseRows : [];
    const currency = (expensesList[0] as any)?.currency || "INR";

    const settlements = simplifyRideBalances(
      participants,
      expensesList.map((e: any) => {
        const meta = parseMeta(e.lineItems);
        return {
          id: e.id as string,
          paidById: e.paidById as string,
          amount: Number(e.amount),
          currency: (e.currency as string) || currency,
          participantIds: participantIds.length ? participantIds : [userId],
          settledByIds: meta.settledBy,
          splits: meta.splits,
        };
      }),
      currency,
    );

    const youOwe = settlements
      .filter((s) => s.fromId === userId && !s.settled)
      .reduce((acc, s) => acc + s.amount, 0);
    const youAreOwed = settlements
      .filter((s) => s.toId === userId && !s.settled)
      .reduce((acc, s) => acc + s.amount, 0);

    return {
      rideId: ride.id,
      rideTitle: ride.title,
      currency,
      youOwe: Math.round(youOwe * 100) / 100,
      youAreOwed: Math.round(youAreOwed * 100) / 100,
      settlements,
    };
  }

  private async receiptLink(value: string | null): Promise<string | null> {
    if (!value?.startsWith("private-receipt:")) return value ?? null;
    const { data, error } = await this.db.getAdminClient().storage.from("receipts").createSignedUrl(value.slice("private-receipt:".length), 300);
    if (error) throw error;
    return data?.signedUrl ?? null;
  }

  @UseGuards(RegisteredRiderGuard)
  @Post("rides/:id/expenses")
  async createExpense(
    @Headers("authorization") auth: string,
    @Param("id") idParam: string,
    @Body() body: CreateExpenseDto,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;
    const ride = await this.resolveRide(userId, idParam);
    if (!ride) throw new NotFoundException("Ride not found");

    const { count } = await this.db
      .getAdminClient()
      .from("ride_participants")
      .select("user_id", { count: "exact", head: true })
      .eq("ride_id", ride.id)
      .eq("rsvp_status", "going");

    const splitCount = Math.max(1, count ?? 1);
    const perRiderShare = Math.round((body.amount / splitCount) * 100) / 100;

    const { data, error } = await this.db
      .getAdminClient()
      .from("ride_expenses")
      .insert({
        ride_id: ride.id,
        paid_by_user_id: userId,
        title: body.title.trim(),
        amount: body.amount,
        currency: body.currency || "INR",
        per_rider_share: perRiderShare,
        split_count: splitCount,
        line_items: { category: body.category, settledBy: [] },
        ai_source: "manual",
      })
      .select("id,ride_id,title,amount,currency,per_rider_share,split_count,created_at")
      .single();

    if (error) throw error;
    return data;
  }

  @UseGuards(RegisteredRiderGuard)
  @Post("expenses/:id/settle")
  async settleExpense(
    @Headers("authorization") auth: string,
    @Param("id") expenseId: string,
    @Body() body?: { debtorId?: string },
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    if (!UUID_RE.test(expenseId)) {
      throw new BadRequestException("Invalid expense identifier");
    }

    const { data: exp, error: fetchErr } = await this.db
      .getAdminClient()
      .from("ride_expenses")
      .select("id,ride_id,paid_by_user_id,line_items")
      .eq("id", expenseId)
      .maybeSingle();

    if (fetchErr) throw fetchErr;
    if (!exp) throw new NotFoundException("Expense not found");

    const admin = this.db.getAdminClient();
    const [{ data: ride }, { data: goingRows }] = await Promise.all([
      admin
        .from("rides")
        .select("id,captain_id")
        .eq("id", exp.ride_id)
        .maybeSingle(),
      admin
        .from("ride_participants")
        .select("user_id,rsvp_status")
        .eq("ride_id", exp.ride_id)
        .eq("rsvp_status", "going"),
    ]);

    const goingIds = new Set(
      (Array.isArray(goingRows) ? goingRows : []).map((r: any) => String(r.user_id)),
    );
    const isCallerMember =
      ride?.captain_id === userId || goingIds.has(userId);
    if (!isCallerMember) {
      throw new ForbiddenException("You are not a member of this ride.");
    }

    const meta = parseMeta(exp.line_items);
    const targetDebtorId = body?.debtorId?.trim() || userId;
    if (!UUID_RE.test(targetDebtorId)) {
      throw new BadRequestException("Invalid debtor identifier");
    }

    if (exp.paid_by_user_id !== userId && targetDebtorId !== userId) {
      throw new ForbiddenException(
        "Only the payer or the debtor of this allocation can mark it settled.",
      );
    }

    const hasCustomSplits =
      meta.splits && Object.keys(meta.splits).length > 0;
    const isAllocatedDebtor =
      targetDebtorId !== exp.paid_by_user_id &&
      (hasCustomSplits
        ? Number(meta.splits![targetDebtorId] ?? 0) > 0
        : goingIds.has(targetDebtorId));

    if (!isAllocatedDebtor) {
      throw new BadRequestException(
        "No recorded debt allocation found for this debtor.",
      );
    }

    const updatedSettled = Array.from(
      new Set([...meta.settledBy, targetDebtorId]),
    );

    const { error: updateErr } = await admin
      .from("ride_expenses")
      .update({
        line_items: {
          category: meta.category,
          settledBy: updatedSettled,
          ...(meta.splits ? { splits: meta.splits } : {}),
        },
      })
      .eq("id", expenseId);

    if (updateErr) throw updateErr;

    return { ok: true, id: expenseId, settled: true };
  }

  @UseGuards(RegisteredRiderGuard)
  @Post("uploads/receipt")
  @UseInterceptors(FileInterceptor("file", { limits: receiptLimits }))
  async uploadReceipt(
    @Headers("authorization") auth: string,
    @UploadedFile() file?: UploadedReceiptFile,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    if (!file) {
      throw new BadRequestException("Receipt image file is required.");
    }
    if (!ALLOWED_RECEIPT_MIMES.has(file.mimetype.toLowerCase())) {
      throw new BadRequestException("Receipt must be a JPEG, PNG, or WebP image.");
    }
    if (file.size > MAX_RECEIPT_BYTES) {
      throw new BadRequestException("Receipt image must be under 5 MB.");
    }

    validateReceipt(file.buffer, file.mimetype.toLowerCase());
    const ext = file.mimetype.split("/")[1] || "jpg";
    const path = `${userId}/${Date.now()}.${ext}`;
    const storage = this.db.getAdminClient().storage.from("receipts");
    const { error } = await storage.upload(path, file.buffer, {
      contentType: file.mimetype,
      upsert: false,
    });

    if (error) throw error;
    const { data: signed, error: signingError } = await storage.createSignedUrl(path, 300);
    if (signingError || !signed?.signedUrl) throw signingError || new Error("Receipt signing failed");
    const publicUrl = signed.signedUrl;

    return {
      url: publicUrl,
      path,
      size: file.size,
      mimeType: file.mimetype,
    };
  }

  @UseGuards(RegisteredRiderGuard)
  @Post("expenses")
  @UseInterceptors(FileInterceptor("receipt", { limits: receiptLimits }))
  async createMultipartExpense(
    @Headers("authorization") auth: string,
    @Body() rawBody: Record<string, any>,
    @UploadedFile() receiptFile?: UploadedReceiptFile,
  ) {
    const session = await this.authService.identity(auth);
    const userId = session.accountId;

    const rideId = String(rawBody.rideId || "").trim();
    if (!UUID_RE.test(rideId)) {
      throw new BadRequestException("Valid rideId is required.");
    }
    const ride = await this.resolveRide(userId, rideId);
    if (!ride) throw new NotFoundException("Ride not found");

    const title = String(rawBody.title || "").trim();
    if (title.length < 2 || title.length > 120) {
      throw new BadRequestException("Title must be 2 to 120 characters.");
    }

    const amount = Number(rawBody.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException("Amount must be greater than 0.");
    }

    const category = (rawBody.category || "Other") as ExpenseCategory;
    const paidByUserId = UUID_RE.test(String(rawBody.paidByUserId || ""))
      ? String(rawBody.paidByUserId)
      : userId;

    let splits: { userId: string; amount: number }[] = [];
    if (rawBody.splits) {
      try {
        splits =
          typeof rawBody.splits === "string"
            ? JSON.parse(rawBody.splits)
            : rawBody.splits;
      } catch {
        throw new BadRequestException("Invalid splits payload.");
      }
    }

    if (Array.isArray(splits) && splits.length > 0) {
      const sum = splits.reduce((acc, s) => acc + Number(s.amount || 0), 0);
      if (Math.abs(sum - amount) > 0.05) {
        throw new BadRequestException("Split amounts must equal the total.");
      }
    }

    let receiptUrl: string | null =
      typeof rawBody.receiptUrl === "string" && rawBody.receiptUrl.trim()
        ? rawBody.receiptUrl.trim()
        : null;

    if (receiptUrl?.startsWith("private-receipt:") && !receiptUrl.startsWith("private-receipt:" + userId + "/")) {
      throw new ForbiddenException("Receipt must belong to this account.");
    }
    if (receiptFile) {
      if (!ALLOWED_RECEIPT_MIMES.has(receiptFile.mimetype.toLowerCase())) {
        throw new BadRequestException("Receipt must be JPEG, PNG, or WebP.");
      }
      if (receiptFile.size > MAX_RECEIPT_BYTES) {
        throw new BadRequestException("Receipt image must be under 5 MB.");
      }
      validateReceipt(receiptFile.buffer, receiptFile.mimetype.toLowerCase());
      const ext = receiptFile.mimetype.split("/")[1] || "jpg";
      const path = `${userId}/${Date.now()}.${ext}`;
      const storage = this.db.getAdminClient().storage.from("receipts");
      const { error: upErr } = await storage.upload(path, receiptFile.buffer, {
        contentType: receiptFile.mimetype,
      });
      if (upErr) throw upErr;
      const { data: signed, error: signingError } = await storage.createSignedUrl(path, 300);
      if (signingError || !signed?.signedUrl) throw signingError || new Error("Receipt signing failed");
      receiptUrl = "private-receipt:" + path;
    }

    const splitCount = Math.max(1, splits.length || 1);
    const perRiderShare = Math.round((amount / splitCount) * 100) / 100;
    const createdAt =
      rawBody.date && Number.isFinite(Date.parse(String(rawBody.date)))
        ? new Date(String(rawBody.date)).toISOString()
        : new Date().toISOString();

    const { data, error } = await this.db
      .getAdminClient()
      .from("ride_expenses")
      .insert({
        ride_id: ride.id,
        paid_by_user_id: paidByUserId,
        title,
        amount,
        currency: rawBody.currency === "USD" ? "USD" : "INR",
        per_rider_share: perRiderShare,
        split_count: splitCount,
        line_items: {
          category,
          settledBy: [],
          splits,
          splitMode: rawBody.splitMode === "custom" ? "custom" : "equal",
        },
        receipt_image_url: receiptUrl,
        ai_source: "manual",
        created_at: createdAt,
      })
      .select("id,ride_id,title,amount,currency,per_rider_share,split_count,receipt_image_url,created_at")
      .single();

    if (error) throw error;
    return data;
  }
}
