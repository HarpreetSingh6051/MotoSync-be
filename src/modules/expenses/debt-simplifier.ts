export interface ExpenseParticipant {
  id: string;
  name: string;
  avatarUrl: string | null;
}

export interface ExpenseRecordInput {
  id: string;
  paidById: string;
  amount: number;
  currency: string;
  participantIds: string[];
  settledByIds?: string[];
  splits?: Record<string, number>;
}

export interface SimplifiedSettlement {
  id: string;
  expenseId: string;
  fromId: string;
  fromName: string;
  fromAvatarUrl: string | null;
  toId: string;
  toName: string;
  toAvatarUrl: string | null;
  amount: number;
  currency: string;
  settled: boolean;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Computes minimal-transaction settlements using greedy debtor/creditor matching.
 * Guarantees at most (N - 1) transfers for N participants with non-zero balances.
 */
export function simplifyRideBalances(
  participants: ExpenseParticipant[],
  expenses: ExpenseRecordInput[],
  currency = "INR",
): SimplifiedSettlement[] {
  const byId = new Map(participants.map((p) => [p.id, p]));
  const net = new Map<string, number>();
  const primaryExpenseForPair = new Map<string, string>();

  for (const p of participants) {
    net.set(p.id, 0);
  }

  for (const exp of expenses) {
    if (!Number.isFinite(exp.amount) || exp.amount <= 0) continue;
    const splitMembers = exp.participantIds.filter((pid) => pid.length > 0);
    if (!splitMembers.length) continue;

    const settledSet = new Set(exp.settledByIds ?? []);
    const customEntries = exp.splits ? Object.entries(exp.splits) : [];
    const useCustom = customEntries.length > 0;

    if (useCustom) {
      for (const [memberId, rawShare] of customEntries) {
        const share = Number(rawShare);
        if (!Number.isFinite(share) || share <= 0) continue;
        if (memberId === exp.paidById || settledSet.has(memberId)) continue;

        net.set(exp.paidById, (net.get(exp.paidById) ?? 0) + share);
        net.set(memberId, (net.get(memberId) ?? 0) - share);

        if (!primaryExpenseForPair.has(`${memberId}->${exp.paidById}`)) {
          primaryExpenseForPair.set(`${memberId}->${exp.paidById}`, exp.id);
        }
        if (!primaryExpenseForPair.has(memberId)) {
          primaryExpenseForPair.set(memberId, exp.id);
        }
      }
      continue;
    }

    const share = exp.amount / splitMembers.length;

    for (const memberId of splitMembers) {
      if (memberId === exp.paidById) continue;
      if (settledSet.has(memberId)) continue;

      net.set(exp.paidById, (net.get(exp.paidById) ?? 0) + share);
      net.set(memberId, (net.get(memberId) ?? 0) - share);

      if (!primaryExpenseForPair.has(`${memberId}->${exp.paidById}`)) {
        primaryExpenseForPair.set(`${memberId}->${exp.paidById}`, exp.id);
      }
      if (!primaryExpenseForPair.has(memberId)) {
        primaryExpenseForPair.set(memberId, exp.id);
      }
    }
  }

  const creditors: { id: string; amount: number }[] = [];
  const debtors: { id: string; amount: number }[] = [];

  for (const [id, raw] of net.entries()) {
    const val = round2(raw);
    if (val > 0.01) creditors.push({ id, amount: val });
    else if (val < -0.01) debtors.push({ id, amount: round2(-val) });
  }

  creditors.sort((a, b) => b.amount - a.amount || a.id.localeCompare(b.id));
  debtors.sort((a, b) => b.amount - a.amount || a.id.localeCompare(b.id));

  const settlements: SimplifiedSettlement[] = [];
  let i = 0;
  let j = 0;

  while (i < debtors.length && j < creditors.length) {
    const debtor = debtors[i];
    const creditor = creditors[j];
    const transfer = round2(Math.min(debtor.amount, creditor.amount));

    if (transfer > 0.01) {
      const fromUser = byId.get(debtor.id);
      const toUser = byId.get(creditor.id);
      const expenseId =
        primaryExpenseForPair.get(`${debtor.id}->${creditor.id}`) ||
        primaryExpenseForPair.get(debtor.id) ||
        expenses[0]?.id ||
        "";

      settlements.push({
        id: `${debtor.id}_${creditor.id}`,
        expenseId,
        fromId: debtor.id,
        fromName: fromUser?.name || "Rider",
        fromAvatarUrl: fromUser?.avatarUrl ?? null,
        toId: creditor.id,
        toName: toUser?.name || "Rider",
        toAvatarUrl: toUser?.avatarUrl ?? null,
        amount: transfer,
        currency,
        settled: false,
      });
    }

    debtor.amount = round2(debtor.amount - transfer);
    creditor.amount = round2(creditor.amount - transfer);

    if (debtor.amount <= 0.01) i += 1;
    if (creditor.amount <= 0.01) j += 1;
  }

  return settlements;
}
