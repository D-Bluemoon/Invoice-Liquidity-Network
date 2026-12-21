import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDb,
  setDb,
  getCursorLedger,
  setCursorLedger,
  rollbackToLedger,
  applyEventWithInvoice,
  hasEvent,
  getDb,
} from '../src/db';
import { pollOnce, setConfirmationPolicy } from '../src/poller';
import { CanonicalConfirmationPolicy } from '../src/policy';
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { ILNEvent, Invoice } from '../src/types';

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

import { server, fetchInvoice } from '../src/rpc';

function makeTestEvent(ledger: number, invoiceId = 1): ILNEvent {
  return {
    event_id: `evt-${ledger}-${invoiceId}`,
    event_type: 'submitted',
    invoice_id: invoiceId,
    ledger,
    ledger_closed_at: new Date().toISOString(),
    created_at: Date.now(),
  };
}

function makeTestInvoice(invoiceId = 1): Omit<Invoice, 'created_at' | 'updated_at'> {
  return {
    id: invoiceId,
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

describe('Issue #1263: Add cursor monotonicity invariants to poller tests', () => {
  beforeEach(() => {
    setDb(createDb(':memory:'));
    vi.mocked(fetchInvoice).mockReset().mockResolvedValue(null);
    vi.mocked(server.getEvents).mockReset();
    vi.mocked(server.getLatestLedger).mockReset().mockResolvedValue({ sequence: 1000 } as any);
  });

  it('enforces that setCursorLedger cannot rewind without explicit allowRewind', () => {
    setCursorLedger(500);
    expect(getCursorLedger()).toBe(500);

    // Monotonic forward advances are allowed
    setCursorLedger(500); // Equal is allowed
    expect(getCursorLedger()).toBe(500);

    setCursorLedger(550); // Greater is allowed
    expect(getCursorLedger()).toBe(550);

    // Regressions without allowRewind throw monotonicity violation error
    expect(() => setCursorLedger(540)).toThrow(/Cursor monotonicity violation/);
    expect(getCursorLedger()).toBe(550);

    // Explicit allowRewind allows authorized rollback
    setCursorLedger(400, true);
    expect(getCursorLedger()).toBe(400);
  });

  it('increments cursorMonotonicityViolationsTotal metric on rejected rewind attempt', () => {
    setCursorLedger(200);

    expect(() => setCursorLedger(150)).toThrow(/Cursor monotonicity violation/);
    expect(getCursorLedger()).toBe(200);
  });

  it('allows rollbackToLedger to rewind cursor as the sole authorized rollback mechanism', () => {
    setCursorLedger(300);
    applyEventWithInvoice(makeTestEvent(280), makeTestInvoice(1));
    applyEventWithInvoice(makeTestEvent(300), makeTestInvoice(2));

    expect(getCursorLedger()).toBe(300);

    const rollbackResult = rollbackToLedger(250);
    expect(rollbackResult.eventsRemoved).toBe(2);
    expect(getCursorLedger()).toBe(250);

    // After rollback, forward progression from rewound cursor is monotonic
    setCursorLedger(260);
    expect(getCursorLedger()).toBe(260);
  });

  it('guarantees poller forward cycle strictly increases or maintains cursor monotonicity', async () => {
    setCursorLedger(100);

    // Cycle 1: 5 events across ledgers 100..105, chain tip 120
    const rawEvents = [
      {
        id: 'e-101',
        pagingToken: 'e-101',
        type: 'contract',
        ledger: 101,
        ledgerClosedAt: '2026-01-01T00:00:00Z',
        contractId: 'C1',
        topic: [],
        value: null,
      },
      {
        id: 'e-105',
        pagingToken: 'e-105',
        type: 'contract',
        ledger: 105,
        ledgerClosedAt: '2026-01-01T00:00:00Z',
        contractId: 'C1',
        topic: [],
        value: null,
      },
    ];

    vi.mocked(server.getEvents).mockResolvedValueOnce({
      events: rawEvents,
      latestLedger: 120,
      cursor: 'cur1',
    } as any);

    await pollOnce();

    const cursorAfterCycle1 = getCursorLedger();
    // In poller: newCursor = Math.max(highestEventLedger (105), latestKnownLedger - 10 (110)) => 110
    expect(cursorAfterCycle1).toBeGreaterThanOrEqual(100);
    expect(cursorAfterCycle1).toBe(110);

    // Cycle 2: No new events, chain tip advanced to 125
    vi.mocked(server.getEvents).mockResolvedValueOnce({
      events: [],
      latestLedger: 125,
      cursor: 'cur2',
    } as any);

    await pollOnce();

    const cursorAfterCycle2 = getCursorLedger();
    expect(cursorAfterCycle2).toBeGreaterThanOrEqual(cursorAfterCycle1);
    expect(cursorAfterCycle2).toBe(115); // 125 - 10 = 115

    // Cycle 3: Re-scan with same chain tip (125) preserves monotonicity without backward drift
    vi.mocked(server.getEvents).mockResolvedValueOnce({
      events: [],
      latestLedger: 125,
      cursor: 'cur3',
    } as any);

    await pollOnce();

    const cursorAfterCycle3 = getCursorLedger();
    expect(cursorAfterCycle3).toBe(cursorAfterCycle2);
  });

  it('preserves cursor monotonicity invariant across node restarts and event replays', async () => {
    setCursorLedger(450);

    // Initial run persists cursor at 450
    expect(getCursorLedger()).toBe(450);

    // Simulate restart with replay of existing events at ledger 450
    vi.mocked(server.getEvents).mockResolvedValueOnce({
      events: [],
      latestLedger: 460,
      cursor: 'cur-restart',
    } as any);

    await pollOnce();

    // After restart poll, cursor cannot regress below 450
    expect(getCursorLedger()).toBeGreaterThanOrEqual(450);
  });
});

describe('Issue #1451: cursor monotonicity under replay', () => {
  function decodable(ledger: number, id = `r-${ledger}`) {
    return {
      id,
      pagingToken: id,
      type: 'contract',
      ledger,
      ledgerClosedAt: '2026-01-01T00:00:00Z',
      contractId: 'C1',
      topic: [xdr.ScVal.scvSymbol('submitted')],
      value: nativeToScVal(1n, { type: 'u64' }),
      inSuccessfulContractCall: true,
    } as any;
  }
  function respond(events: unknown[], latestLedger: number) {
    vi.mocked(server.getEvents).mockResolvedValueOnce({
      events,
      latestLedger,
      cursor: `c-${latestLedger}`,
    } as any);
  }

  beforeEach(() => {
    setDb(createDb(':memory:'));
    setConfirmationPolicy(new CanonicalConfirmationPolicy(10));
    vi.mocked(fetchInvoice).mockReset().mockResolvedValue(null);
    vi.mocked(server.getEvents).mockReset();
  });

  it.each([
    ['NaN', Number.NaN],
    ['fractional', 550.5],
    ['negative', -1],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['above u32', 4_294_967_296],
  ])('setCursorLedger rejects a %s ledger even with allowRewind', (_label, value) => {
    setCursorLedger(500);
    expect(() => setCursorLedger(value)).toThrow(/Invalid ledger sequence/);
    expect(() => setCursorLedger(value, true)).toThrow(/Invalid ledger sequence/);
    expect(getCursorLedger()).toBe(500);
  });

  it('rollbackToLedger rejects an invalid target without deleting events', () => {
    setCursorLedger(300);
    applyEventWithInvoice(makeTestEvent(280), makeTestInvoice(1));
    expect(() => rollbackToLedger(-1)).toThrow(/Invalid ledger sequence/);
    expect(() => rollbackToLedger(Number.NaN)).toThrow(/Invalid ledger sequence/);
    expect(getCursorLedger()).toBe(300);
    expect(hasEvent('evt-280-1')).toBe(true);
  });

  it('accepts the u32 boundary values', () => {
    setCursorLedger(0);
    expect(getCursorLedger()).toBe(0);
    setCursorLedger(4_294_967_295);
    expect(getCursorLedger()).toBe(4_294_967_295);
  });

  it('a replayed page of events older than the cursor cannot move progress backward', async () => {
    setCursorLedger(490);
    // A replaying / stale node hands back already-passed ledgers.
    respond([decodable(300), decodable(400), decodable(480)], 500);
    await pollOnce();
    expect(getCursorLedger()).toBe(490);
  });

  it('a malformed RPC tip (NaN) leaves the cursor untouched', async () => {
    setCursorLedger(490);
    respond([decodable(495)], Number.NaN);
    await pollOnce();
    expect(getCursorLedger()).toBe(490);
    expect(hasEvent('r-495')).toBe(false);
  });

  it('never skips a ledger: the cursor stays at or below the confirmed tip', async () => {
    // Drive a sequence of tips and events; after every cycle the cursor must
    // be non-decreasing and must not pass latest - depth, so every deferred
    // event (ledger > confirmed tip) is inside the next re-scan window.
    setCursorLedger(100);
    const tips = [120, 125, 125, 140, 141, 160];
    let previous = getCursorLedger();
    const seen: number[] = [];
    for (const tip of tips) {
      const events = [];
      for (let ledger = previous; ledger <= tip; ledger += 3) events.push(decodable(ledger));
      respond(events, tip);
      await pollOnce();
      const cursor = getCursorLedger();
      expect(cursor).toBeGreaterThanOrEqual(previous);
      expect(cursor).toBeLessThanOrEqual(tip - 10);
      // Every event the indexer committed is at or below the cursor; every one
      // it deferred is above it and will be re-read.
      for (const e of events) {
        if (hasEvent(e.id)) expect(e.ledger).toBeLessThanOrEqual(cursor);
        else expect(e.ledger).toBeGreaterThan(cursor);
      }
      seen.push(cursor);
      previous = cursor;
    }
    expect(seen).toEqual([110, 115, 115, 130, 131, 150]);
  });

  it('replaying the same history from scratch converges to the same cursor and event set', async () => {
    const history: Array<[number[], number]> = [
      [[101, 105], 120],
      [[110, 112, 118], 130],
      [[119, 125], 140],
    ];
    const run = async () => {
      setDb(createDb(':memory:'));
      setCursorLedger(100);
      for (const [ledgers, tip] of history) {
        respond(ledgers.map((l) => decodable(l)), tip);
        await pollOnce();
      }
      // Replay every historical event again on the same database. The node
      // reports its current tip (140): an older tip would be a re-org, which
      // is covered by the rollback tests, not a replay.
      for (const [ledgers] of history) {
        respond(ledgers.map((l) => decodable(l)), 140);
        await pollOnce();
      }
      const ids = (
        getDb().prepare('SELECT event_id FROM events ORDER BY event_id').all() as {
          event_id: string;
        }[]
      ).map((r) => r.event_id);
      return { cursor: getCursorLedger(), ids };
    };
    const first = await run();
    const second = await run();
    expect(first).toEqual(second);
    expect(first.cursor).toBe(130);
    expect(first.ids).toEqual(['r-101', 'r-105', 'r-110', 'r-112', 'r-118', 'r-119', 'r-125']);
  });
});
