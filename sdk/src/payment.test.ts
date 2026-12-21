import { describe, expect, it, vi } from "vitest";
import { PaymentProcessor } from "../src/payment";

function processor() {
  return new PaymentProcessor({
    getInvoice: vi.fn().mockResolvedValue({ id: 1n, amount: 100n, fundedAmount: 0n, status: "Pending", tokenId: "USDC" }),
    fundInvoice: vi.fn().mockResolvedValue({ hash: "tx" }),
  });
}

describe("PaymentProcessor read snapshots", () => {
  it("does not expose mutable history or token arrays", async () => {
    const p = processor();
    const created = await p.payPartial({ invoiceId: 1n, address: "GABC", amount: 10n, tokenId: "USDC" });
    created.status = "failed";
    created.tokens[0]!.amount = 999n;
    const read = p.getPaymentHistory({ address: "GABC" });
    expect(read[0]!.status).toBe("completed");
    expect(read[0]!.tokens[0]!.amount).toBe(10n);
  });

  it("filters history by recorded address and snapshots schedules", () => {
    const p = processor();
    const scheduled = p.schedulePayment({ invoiceId: 1n, address: "GABC", tokenId: "USDC", amount: 1n, executeAt: Math.floor(Date.now() / 1000) + 60 });
    scheduled.status = "cancelled";
    expect(p.getScheduledPayments()[0]!.status).toBe("scheduled");
    expect(p.getPaymentHistory({ address: "GXYZ" })).toEqual([]);
  });
});
