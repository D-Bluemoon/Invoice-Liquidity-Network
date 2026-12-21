# Confirmation Depth, Cursor Monotonicity and Crash Recovery

This page records the verified behaviour of the indexer's progress tracking
(issues #1448–#1451). Every statement under "Verified behaviour" is covered by
a test in `indexer/tests/`; residual risks and maintainer decisions are listed
separately at the end.

## Source of truth

| State | Where it lives | Written by |
|---|---|---|
| Indexing progress | `cursor` table, single row `id = 1`, `last_ledger` | `setCursorLedger` (forward only), `rollbackToLedger` (authorised rewind) |
| Indexed events | `events` table, primary key `event_id` | `applyEventWithInvoice`, in one transaction with the invoice row |
| Invoice state | `invoices` table | same transaction as its event |
| Pending re-org work | `fork_decisions` table | `recordForkDecision`, completed inside `rollbackToLedger` |
| Confirmation depth | `CONFIRMATION_DEPTH` (validated at startup), held by `CanonicalConfirmationPolicy` | `src/policy.ts` |

The chain itself (via RPC `getEvents` / `latestLedger`) is authoritative for
what *should* be indexed; the SQLite rows above are authoritative for what
*has* been indexed.

## Confirmation-depth policy (#1449)

With depth `N` and an RPC tip `T`:

- An event at ledger `L` is processed only when `T - L >= N`. The boundary
  `L = T - N` is confirmed; `L = T - N + 1` is deferred.
- After a cycle the cursor is `max(highest processed event ledger, T - N)`,
  never lower than the stored cursor. The confirmed tip is clamped at 0 when
  the chain is shorter than `N`.
- Deferred events are not stored anywhere. They are re-read on the next cycle
  because the next scan starts at the cursor (inclusive) and every deferred
  event is above it.

| Case | Behaviour | Test |
|---|---|---|
| Normal | Events at or below `T - N` processed, cursor → `T - N` | `confirmation-depth.test.ts` |
| Depth 0 | Tip events processed immediately | same |
| Repeated delivery | Already-stored event is skipped by `event_id` (no RPC fetch) | "re-delivered confirmed event exactly once" |
| Stale RPC (tip moves back but stays ≥ cursor) | No rollback, cursor unchanged, nothing newly confirmed | "stale RPC node reports an older tip" |
| Event reported above the RPC tip | Never confirmed, even at depth 0 | "never confirms an event reported above the RPC tip" |
| Shallow re-org inside the unconfirmed window | Nothing to roll back: those ledgers were never indexed | "shallow tip re-org" |
| Re-org below the cursor (tip < cursor) | Bounded rollback (≤ 100 ledgers) recorded in `fork_decisions`, retried ≤ 3 times per cycle | `reorg-idempotency.test.ts`, `poller.test.ts` |
| Interrupted (confirmed event fails to fetch) | Cycle throws, cursor not advanced to the confirmed tip; event re-read next cycle | "confirmed event fails" |
| Depth raised at runtime | Cursor does not rewind; already-indexed events stay | "raising the depth at runtime" |
| Depth lowered at runtime | Previously deferred events are released on the next cycle | same |
| Invalid depth (`-1`, `1.5`, `NaN`, `> 1000`) | Rejected by startup validation **and** by the policy; startup validation and the policy accept exactly the same values | `config-validation.test.ts` "agrees with the runtime confirmation policy" |

## Cursor monotonicity under replay (#1451)

- `setCursorLedger` refuses to move the cursor backward unless `allowRewind`
  is passed; the only production rewind path is `rollbackToLedger`.
- Both functions reject a value that is not a ledger sequence: `NaN`,
  `Infinity`, fractional, negative, or above `4,294,967,295` (u32). Previously
  `NaN` slipped past the `ledger < current` comparison and a fractional value
  such as `100.5` was persisted.
- A replayed or stale page of events below the cursor cannot lower it.
- A malformed RPC tip (`NaN`) leaves the cursor untouched and confirms nothing.
- No-skip invariant: after every cycle `cursor <= T - N` and every event that
  was *not* stored has `ledger > cursor`, so it is inside the next scan window.
- Replaying the full history on the same database converges to the same
  cursor and the same event set.

## Crash recovery across cursor boundaries (#1450)

An event and its invoice state commit in one transaction; the cursor is
written afterwards, once per page and once at the end of the cycle.

| Process stops… | Persisted | On restart |
|---|---|---|
| after decode, before commit | nothing for the event | event re-read and applied once |
| during commit (transaction aborts) | nothing — no orphaned event row | event re-read and applied once |
| after commit, before the cursor write | event row, old cursor | event deduplicated by `event_id`; no invoice re-fetch |
| between pages | page-1 events, cursor at page-1's highest ledger | re-scan starts at that ledger (inclusive), so events later in the same ledger are not skipped |
| after the cursor commit | event row and new cursor | resumes exactly at the stored cursor (verified with a file-backed database reopened in a new connection) |
| during a re-org rollback | pending `fork_decisions` row | rollback re-applied, quarantined after 3 failed attempts (`quarantine.test.ts`) |

## Startup configuration (#1448)

Network, RPC, database and confirmation settings fail closed before any
service starts; see [configuration.md](configuration.md#startup-validation).
Rules added in this change:

- mainnet passphrase without `CONTRACT_ID` is an error in every `NODE_ENV`;
- `START_LEDGER` is capped at the u32 ledger range;
- `DB_PATH` that exists but is a directory or is not readable and writable is
  an error (previously only the parent directory was checked);
- `ARCHIVE_DB_PATH` resolving to `DB_PATH` is an error; `ANALYTICS_DB_PATH`
  resolving to `DB_PATH` is a warning;
- `CONFIRMATION_DEPTH=0` on mainnet is a warning.

## Residual risk and maintainer decisions

- **Cache invalidation after commit.** If the process stops after an event
  commits but before `invalidateInvoiceCache` runs, a Redis entry can serve
  the previous invoice state until its TTL expires. Replay does not repair this
  because the event is deduplicated. *Decision needed:* invalidate on startup,
  or accept the TTL bound.
- **Undecodable events are not recorded.** Events with an unknown type or no
  topic are skipped without a row, so they are re-decoded on every re-scan.
  This is harmless to correctness but costs work.
- **Shallow re-orgs are invisible by design.** Only `tip < cursor` triggers a
  rollback. With `N = 0` an event indexed at the tip and then orphaned is not
  detected until the tip falls below the cursor. This is why depth 0 warns on
  mainnet. *Decision needed:* whether depth 0 should be an error on mainnet.
- **Changing the depth does not re-validate indexed history.** Raising `N`
  keeps events that were indexed under the smaller depth.
- **RPC honesty.** The policy trusts `latestLedger` from the configured RPC
  node(s). A node that reports a fabricated tip far ahead can make events look
  confirmed early. Cross-checking tips across fallbacks is out of scope here.
- **Config is not checked against the live chain.** Startup validation does not
  call the RPC node, so a syntactically valid contract ID that is not
  deployed on the configured network is not detected at startup.
