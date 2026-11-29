import { simplifyRideBalances } from "./debt-simplifier";

describe("simplifyRideBalances (minimal-transaction debt simplifier)", () => {
  const riders = [
    { id: "u1", name: "Harpreet", avatarUrl: null },
    { id: "u2", name: "Rahul", avatarUrl: null },
    { id: "u3", name: "Aman", avatarUrl: null },
    { id: "u4", name: "Vikram", avatarUrl: null },
  ];

  it("splits a single expense evenly", () => {
    const res = simplifyRideBalances(riders.slice(0, 2), [
      {
        id: "e1",
        paidById: "u1",
        amount: 900,
        currency: "INR",
        participantIds: ["u1", "u2"],
      },
    ]);
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({
      fromId: "u2",
      toId: "u1",
      amount: 450,
      currency: "INR",
      settled: false,
    });
  });

  it("preserves a one-cent debt", () => {
    const result = simplifyRideBalances(riders.slice(0, 2), [{
      id: "cent", paidById: "u1", amount: 0.02, currency: "INR", participantIds: ["u1", "u2"],
    }]);
    expect(result).toHaveLength(1);
    expect(result[0].amount).toBe(0.01);
  });

  it("collapses circular 3-person debts into a single minimal transfer", () => {
    // u1 pays 300 for u1+u2 (u2 owes u1 150)
    // u2 pays 300 for u2+u3 (u3 owes u2 150)
    // Net: u1 +150, u2 0, u3 -150 -> only 1 transfer: u3 -> u1 (150)!
    const res = simplifyRideBalances(riders.slice(0, 3), [
      {
        id: "e1",
        paidById: "u1",
        amount: 300,
        currency: "INR",
        participantIds: ["u1", "u2"],
      },
      {
        id: "e2",
        paidById: "u2",
        amount: 300,
        currency: "INR",
        participantIds: ["u2", "u3"],
      },
    ]);
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({
      fromId: "u3",
      toId: "u1",
      amount: 150,
    });
  });

  it("produces at most N-1 transactions for multi-payer 4-rider trips", () => {
    const ids = ["u1", "u2", "u3", "u4"];
    const res = simplifyRideBalances(riders, [
      { id: "e1", paidById: "u1", amount: 1200, currency: "INR", participantIds: ids },
      { id: "e2", paidById: "u2", amount: 400, currency: "INR", participantIds: ids },
      { id: "e3", paidById: "u1", amount: 200, currency: "INR", participantIds: ["u1", "u3"] },
    ]);
    expect(res.length).toBeLessThanOrEqual(3);
    const totalTransferred = res.reduce((acc, s) => acc + s.amount, 0);
    expect(totalTransferred).toBe(900);
  });

  it("excludes riders who already settled an expense", () => {
    const res = simplifyRideBalances(riders.slice(0, 2), [
      {
        id: "e1",
        paidById: "u1",
        amount: 900,
        currency: "INR",
        participantIds: ["u1", "u2"],
        settledByIds: ["u2"],
      },
    ]);
    expect(res).toHaveLength(0);
  });
});
