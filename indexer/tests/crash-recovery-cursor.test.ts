import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { afterAll, afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  applyEventWithInvoice,
  createDb,
  getCursorLedger,
  getDb,
  hasEvent,
  rollbackToLedger,
  setCursorLedger,
  setDb,
} from '../src/db';
import { pollOnce, setConfirmationPolicy } from '../src/poller';
import { CanonicalConfirmationPolicy } from '../src/policy';
import type { Invoice } from '../src/types';

vi.mock('../src/rpc', () => ({
  fetchInvoice: vi.fn(),
  server: {
    getEvents: vi.fn(),
    getLatestLedger: vi.fn(),
  },
}));

vi.mock('../src/cache', () => ({
  invalidateInvoiceCache: vi.fn().mockResolvedValue(undefined),
}));

import { fetchInvoice, server } from '../src/rpc';

/**
 * Crash recovery across persisted cursor boundaries (#1450).
 *
 * Source of truth: the SQLite `cursor` row plus the `events` table. An event
 * and its invoice state are written in one transaction
 * (`applyEventWithInvoice`); the cursor is written separately, *after* the
 * events it covers. Restart re-scans from the stored cursor (inclusive) and
 * relies on event-id deduplication, so every stop point either replays work
 * or skips already-committed work — never loses it.
 *
 *   stop point                     persisted state          on restart
 *   ─────────────────────────────  ───────────────────────  ─────────────────────────
 *   after decode, before commit    nothing for the event    event re-read and applied
 *   during commit (tx aborts)      nothing (atomic)         event re-read and applied
 *   after commit, before cursor    event row, old cursor    event deduplicated
 *   between pages                  page-1 events + cursor   resumes at page-1 ledger
 *   after cursor commit            event row, new cursor    nothing to redo
 */

const tmp = mkdtempSync(join(tmpdir(), 'iln-crash-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function rawEvent(ledger: number, id: string, invoiceId = 1) {
  return {
    id,
    pagingToken: id,
    type: 'contract',
    ledger,
    ledgerClosedAt: '2026-01-01T00:00:00Z',
    contractId: 'C_TEST',
    topic: [xdr.ScVal.scvSymbol('submitted')],
    value: nativeToScVal(BigInt(invoiceId), { type: 'u64' }),
    inSuccessfulContractCall: true,
  } as any;
}

function invoice(id: number): Omit<Invoice, 'created_at' | 'updated_at'> {
  return {
    id,
    freelancer: 'G_FREELANCER',
    payer: 'G_PAYER',
    amount: '10000000',
    due_date: 1735689600,
    discount_rate: 300,
    status: 'Pending',
    funder: null,
    funded_at: null,
  };
}

function respond(events: unknown[], latestLedger: number, cursor = `c-${latestLedger}`) {
  vi.mocked(server.getEvents).mockResolvedValueOnce({ events, latestLedger, cursor } as any);
}

const eventCount = () =>
  (getDb().prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;

describe('Crash recovery & cursor rollback tests (#1265 & #1266)', () => {
  beforeEach(() => {
    setDb(createDb(':memory:'));
  });
  it('preserves cursor sequence across crashes and restarts', () => {
    setCursorLedger(1000);
    expect(getCursorLedger()).toBe(1000);

    // Simulate crash and resume
    const resumedCursor = getCursorLedger();
    expect(resumedCursor).toBe(1000);
  });

  it('rolls back cursor boundedly on reorg', () => {
    setCursorLedger(2000);
    rollbackToLedger(1950);
    expect(getCursorLedger()).toBe(1950);
  });
});

describe('Crash recovery across persisted cursor boundaries (#1450)', () => {
  beforeEach(() => {
    setDb(createDb(':memory:'));
    setConfirmationPolicy(new CanonicalConfirmationPolicy(10));
    vi.mocked(fetchInvoice).mockReset().mockImplementation(async (id: number) => invoice(id));
    vi.mocked(server.getEvents).mockReset();
    vi.mocked(server.getLatestLedger).mockReset().mockResolvedValue({ sequence: 1000 } as any);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stop after decode, before commit: nothing is persisted and the event is replayed', async () => {
    setCursorLedger(100);
    vi.useFakeTimers();
    // The event decodes, then the invoice fetch fails on every retry — the
    // process gives up before the transaction is opened.
    vi.mocked(fetchInvoice).mockRejectedValue(new Error('process stopped'));
    respond([rawEvent(105, 'e-105')], 200);
    const run = expect(pollOnce()).rejects.toThrow('process stopped');
    await vi.runAllTimersAsync();
    await run;
    vi.useRealTimers();

    expect(hasEvent('e-105')).toBe(false);
    expect(getCursorLedger()).toBe(100);

    // Restart: the same range is re-read and the event is applied once.
    vi.mocked(fetchInvoice).mockReset().mockImplementation(async (id: number) => invoice(id));
    respond([rawEvent(105, 'e-105')], 200);
    await pollOnce();
    expect(hasEvent('e-105')).toBe(true);
    expect(getCursorLedger()).toBe(190);
  });

  it('stop during commit: an aborted transaction leaves no orphaned event row', async () => {
    setCursorLedger(100);
    // An invoice row that violates NOT NULL aborts the event+invoice transaction.
    vi.mocked(fetchInvoice).mockResolvedValueOnce({ ...invoice(1), freelancer: null } as any);
    respond([rawEvent(105, 'e-105')], 200);
    await expect(pollOnce()).rejects.toThrow();

    expect(hasEvent('e-105')).toBe(false);
    expect(eventCount()).toBe(0);
    expect(getCursorLedger()).toBe(100);

    respond([rawEvent(105, 'e-105')], 200);
    await pollOnce();
    expect(hasEvent('e-105')).toBe(true);
    expect(getCursorLedger()).toBe(190);
  });

  it('stop after commit, before the cursor write: replay deduplicates instead of re-applying', async () => {
    setCursorLedger(100);
    // The previous process committed e-105 and died before advancing the cursor.
    applyEventWithInvoice(
      {
        event_id: 'e-105',
        event_type: 'submitted',
        invoice_id: 1,
        ledger: 105,
        ledger_closed_at: '2026-01-01T00:00:00Z',
        created_at: Date.now(),
      },
      invoice(1)
    );
    expect(getCursorLedger()).toBe(100);

    respond([rawEvent(105, 'e-105'), rawEvent(107, 'e-107', 2)], 200);
    await pollOnce();

    // Only the new event triggered an invoice fetch; the committed one was skipped.
    expect(fetchInvoice).toHaveBeenCalledTimes(1);
    expect(fetchInvoice).toHaveBeenCalledWith(2);
    expect(eventCount()).toBe(2);
    expect(getCursorLedger()).toBe(190);
  });

  it('stop between pages: resumes at the last committed page boundary without skipping', async () => {
    setCursorLedger(100);
    // Page 1 is a full page (200 events) ending at ledger 120; the second
    // page request fails as if the process stopped.
    const page1 = Array.from({ length: 200 }, (_, i) =>
      rawEvent(101 + Math.floor(i / 10), `p1-${i}`, 1 + (i % 5))
    );
    respond(page1, 500, 'page-2');
    vi.mocked(server.getEvents).mockRejectedValueOnce(new Error('process stopped'));
    await expect(pollOnce()).rejects.toThrow('process stopped');

    // Cursor was persisted at the highest ledger of the committed page only.
    expect(getCursorLedger()).toBe(120);
    expect(eventCount()).toBe(200);

    // Restart re-scans ledger 120 inclusively: page-1 events at 120 are
    // deduplicated and later events at the same ledger are not skipped.
    const fetchesBefore = vi.mocked(fetchInvoice).mock.calls.length;
    respond([...page1.slice(190), rawEvent(120, 'late-120', 9), rawEvent(130, 'e-130', 9)], 500);
    await pollOnce();

    expect(hasEvent('late-120')).toBe(true);
    expect(hasEvent('e-130')).toBe(true);
    expect(vi.mocked(fetchInvoice).mock.calls.length - fetchesBefore).toBe(2);
    expect(eventCount()).toBe(202);
    expect(getCursorLedger()).toBe(490);
  });

  it('stop after the cursor commit: a real restart on the same file resumes exactly there', async () => {
    const path = join(tmp, 'restart.db');
    let db = createDb(path);
    setDb(db);
    setCursorLedger(100);
    respond([rawEvent(105, 'e-105')], 200);
    await pollOnce();
    expect(getCursorLedger()).toBe(190);
    db.close();

    // New process: reopen the persisted file.
    db = createDb(path);
    setDb(db);
    expect(getCursorLedger()).toBe(190);
    expect(hasEvent('e-105')).toBe(true);

    respond([], 205);
    await pollOnce();
    expect(vi.mocked(server.getEvents).mock.calls.at(-1)?.[0]).toMatchObject({ startLedger: 190 });
    expect(getCursorLedger()).toBe(195);
    expect(fetchInvoice).toHaveBeenCalledTimes(1);
    db.close();
  });

  it('repeated restarts with no new chain data leave cursor and events unchanged', async () => {
    setCursorLedger(100);
    respond([rawEvent(105, 'e-105')], 200);
    await pollOnce();
    for (let i = 0; i < 3; i++) {
      respond([rawEvent(105, 'e-105')], 200);
      await pollOnce();
    }
    expect(getCursorLedger()).toBe(190);
    expect(eventCount()).toBe(1);
    expect(fetchInvoice).toHaveBeenCalledTimes(1);
  });
});
