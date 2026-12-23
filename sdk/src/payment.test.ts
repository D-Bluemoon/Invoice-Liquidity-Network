import { describe, expect, it, vi } from 'vitest';
import { PaymentProcessor, type PaymentClient } from './payment';

function client(overrides: Partial<PaymentClient> = {}): PaymentClient {
  return {
    fundInvoice: vi.fn().mockResolvedValue({ hash: 'tx-1' }),
    getInvoice: vi.fn().mockResolvedValue({
      id: 7n,
      amount: 100n,
      fundedAmount: 0n,
      status: 'open',
      tokenId: 'USDC',
    }),
    ...overrides,
  };
}

describe('PaymentProcessor scheduling and payment routing', () => {
  it('rejects invalid, non-finite, past, and current dates without persisting records', () => {
    const processor = new PaymentProcessor(client(), { now: () => 1_000_000 });
    const before = processor.getScheduledPayments();

    for (const executeAt of [new Date(Number.NaN), Number.NaN, Number.POSITIVE_INFINITY, 999, 1000]) {
      expect(() => processor.schedulePayment({ invoiceId: 7n, tokenId: 'USDC', amount: 1n, executeAt })).toThrow();
    }
    expect(processor.getScheduledPayments()).toEqual(before);
  });

  it('truncates fractional seconds and stores the normalized timestamp', () => {
    const processor = new PaymentProcessor(client(), { now: () => 1_000_000 });
    const payment = processor.schedulePayment({
      invoiceId: 7n,
      tokenId: 'USDC',
      amount: 1n,
      executeAt: 1001.9,
    });
    expect(payment.executeAt).toBe(1001);
  });

  it('routes every multi-token transfer with its own token ID', async () => {
    const paymentClient = client();
    const processor = new PaymentProcessor(paymentClient);
    const records = await processor.payMultiToken({
      invoiceId: 7n,
      tokens: [
        { tokenId: 'USDC', amount: 40n },
        { tokenId: 'EURC', amount: 60n },
      ],
    });

    expect(paymentClient.fundInvoice).toHaveBeenNthCalledWith(1, 7n, 40n, 'USDC');
    expect(paymentClient.fundInvoice).toHaveBeenNthCalledWith(2, 7n, 60n, 'EURC');
    expect(records.map((record) => record.tokens[0].tokenId)).toEqual(['USDC', 'EURC']);
  });

  it('reports local and on-chain amounts separately during verification', async () => {
    const paymentClient = client({
      getInvoice: vi.fn().mockResolvedValue({ id: 7n, amount: 100n, fundedAmount: 90n, status: 'open', tokenId: 'USDC' }),
    });
    const processor = new PaymentProcessor(paymentClient);
    await processor.payPartial({ invoiceId: 7n, amount: 10n, tokenId: 'USDC' });

    const result = await processor.verifyPayment(7n);
    expect(result.verified).toBe(false);
    expect(result.paidAmount).toBe(10n);
    expect(result.localPaidAmount).toBe(10n);
    expect(result.onChainFundedAmount).toBe(90n);
    expect(result.remainingAmount).toBe(10n);
    expect(result.isFullyPaid).toBe(false);
  });

  it('retries transient failures with bounded exponential backoff', async () => {
    let now = 2_000_000;
    const transient = Object.assign(new Error('RPC unavailable'), { failureKind: 'retryable' as const });
    const fundInvoice = vi
      .fn()
      .mockRejectedValueOnce(transient)
      .mockResolvedValueOnce({ hash: 'tx-retry' });
    const processor = new PaymentProcessor(client({ fundInvoice }), {
      now: () => now,
      retryBackoffSeconds: 10,
      maxAttempts: 3,
    });
    processor.schedulePayment({ invoiceId: 7n, tokenId: 'USDC', amount: 1n, executeAt: now / 1000 + 1 });
    now += 2_000;
    await (processor as unknown as { runSchedulerTick: () => Promise<void> }).runSchedulerTick();
    const retry = processor.getScheduledPayments()[0];
    expect(retry.status).toBe('scheduled');
    expect(retry.attempts).toBe(1);
    expect(retry.nextRetryAt).toBe(now / 1000 + 10);

    now += 10_000;
    await (processor as unknown as { runSchedulerTick: () => Promise<void> }).runSchedulerTick();
    expect(processor.getScheduledPayments()[0].status).toBe('completed');
    expect(fundInvoice).toHaveBeenCalledTimes(2);
  });

  it('does not retry an uncertain submission result', async () => {
    let now = 3_000_000;
    const uncertain = Object.assign(new Error('submission status unknown'), { failureKind: 'uncertain' as const });
    const fundInvoice = vi.fn().mockRejectedValue(uncertain);
    const processor = new PaymentProcessor(client({ fundInvoice }), { now: () => now });
    processor.schedulePayment({ invoiceId: 7n, tokenId: 'USDC', amount: 1n, executeAt: now / 1000 + 1 });
    now += 2_000;
    await (processor as unknown as { runSchedulerTick: () => Promise<void> }).runSchedulerTick();
    expect(processor.getScheduledPayments()[0].status).toBe('uncertain');
    expect(processor.getScheduledPayments()[0].nextRetryAt).toBeUndefined();
    now += 60_000;
    await (processor as unknown as { runSchedulerTick: () => Promise<void> }).runSchedulerTick();
    expect(fundInvoice).toHaveBeenCalledTimes(1);
  });
});
