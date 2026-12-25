# Guardian bot reference

The Guardian bot (`guardian/`) is the runtime half of the pipeline: a
TypeScript monitor that, when run against a deployed `Vault` on Base L2,
re-checks all 12 invariants and persists any violation to Supabase. It runs two
ways from one shared core (`fetcher` → `evaluator` → `router`): as a per-block
daemon (`bot.ts`, ~2 s cadence), and as a single-pass check (`once.ts`) for
hosts that cannot keep a process alive — notably the free, best-effort
**scheduled GitHub Actions** job in
[`.github/workflows/guardian-monitor.yml`](../.github/workflows/guardian-monitor.yml)
(~5-min cadence) against the public demo vault. See
[setup.md](setup.md#hosting-the-bot-for-free-github-actions). It is a reference
implementation, not a hardened production service.

This document is the module-by-module reference. For the bigger picture see
[architecture.md](architecture.md#layer-3--runtime-monitor); for running it
see [setup.md](setup.md#6-configure-and-start-the-guardian-bot).

---

## At a glance

| | |
|---|---|
| **Language** | TypeScript, strict mode, ESM (`"type": "module"`) |
| **Chain client** | [`viem`](https://viem.sh) — `viem`, never `ethers.js` |
| **RPC** | Alchemy WebSocket (`wss://…g.alchemy.com/v2/<key>`) |
| **Persistence** | Supabase (`@supabase/supabase-js`), service-role key |
| **Logging** | `pino` + `pino-pretty` — structured, never `console.log` |
| **Runtime** | Node ≥ 22 (`@supabase/supabase-js` needs a global `WebSocket`). `npm run dev` (tsx) or `npm run build && npm start` (tsup → ESM); single-pass via `npx tsx src/once.ts` |
| **Entry point** | `guardian/src/bot.ts` (daemon) · `guardian/src/once.ts` (single-pass) |

### Module map

```
bot.ts        orchestration — config, clients, block loop, lifecycle
  ├─ fetcher.ts     event scan + one multicall → a VaultState snapshot
  ├─ evaluator.ts   VaultState → 12 InvariantResults (1:1 mirror of the harness)
  ├─ router.ts      InvariantResults → Supabase rows  (alerts + blocks_checked)
  └─ types.ts       shared interfaces — no logic
```

The bot is intentionally a straight pipeline: **fetch → evaluate → route**, one
pass per block. There is no queue, no retry loop, no in-memory history — the
dashboard derives all history from Supabase.

---

## The per-block lifecycle

`bot.ts` subscribes to new block numbers with `client.watchBlockNumber`. Each
block runs `onBlock`:

```
new block ─▶ re-entrancy guard ─▶ incremental user scan ─▶ fetchVaultState ─▶ evaluateInvariants ─▶ split
              (skip if busy)       (new event addresses)    (1 multicall)        (12 checks)         │
                                                                                                     ├─▶ logBlockCheck   (always)
                                                                                                     └─▶ logAlertToSupabase (if violations)
```

1. **Re-entrancy guard.** A module-level `checking` boolean skips a block if
   the previous check is still running — Base produces blocks every ~2 s, and a
   slow RPC round-trip must never let two checks overlap.
2. **Incremental user scan.** Any addresses that appeared in `Deposited`,
   `Borrowed` or `Liquidated` events since the last checked block are added to
   the known-user set, so the per-user invariants see the exact current actors.
3. **Fetch.** `fetchVaultState` reads the snapshot (one multicall — see below).
4. **Evaluate.** `evaluateInvariants` runs the twelve checks. Detection latency
   is measured as `Date.now()` before the fetch versus after evaluation.
5. **Route.** `logBlockCheck` writes one `blocks_checked` row for *every*
   block (liveness + latency history). If any invariant failed,
   `logAlertToSupabase` writes one `alerts` row per violation.
6. **Always finish.** A `finally` block clears `checking`; a `try/catch` around
   the whole body logs and swallows any error so one bad block never kills the
   daemon.

---

## `bot.ts`

The orchestrator. Responsibilities:

### Configuration — `loadConfig()`

Reads and validates the environment, returning a fully-resolved
[`BotConfig`](#typests). It **throws at startup** — the bot never runs
partially configured.

| Variable | Required | Purpose |
|----------|----------|---------|
| `ALCHEMY_KEY` | yes | Alchemy API key; interpolated into the WebSocket URL. |
| `VAULT_ADDRESS` | yes | Deployed vault. Validated against `/^0x[0-9a-fA-F]{40}$/`. |
| `DEBT_ASSET` | yes | The vault's debt ERC-20 (lent and borrowed). Same address validation. The collateral asset and oracle are read from the vault on-chain, not configured. |
| `SUPABASE_URL` | yes | Supabase project URL. |
| `SUPABASE_SERVICE_KEY` | yes | **Service-role** key — bypasses RLS so the bot can insert. |
| `VAULT_DEPLOY_BLOCK` | no | Block the vault was deployed at — the start of the event scan that seeds the user set. Defaults to `0`. |
| `CATCHUP_MINUTES` | no | `once.ts` only: minutes to keep committing windows toward head. Defaults to `5`; the scheduled runner uses `25`. |
| `LOG_RANGE` | no | Blocks per `eth_getLogs` request. Defaults to `10` (Alchemy free tier); the public Base RPC allows `200`, which the scheduled runner uses. |
| `BLOCK_POLL_INTERVAL_MS` | no | Block poll interval; defaults to `2000`. |
| `CHAIN` | no | `base-sepolia` (default) or `base`. Selects the Alchemy host and viem chain. |

Address-shaped variables are regex-checked up front, so a typo fails fast with
a clear message instead of surfacing as an obscure RPC error on every block.

> **Why the service-role key?** Supabase RLS grants `select` to everyone but
> grants `insert` to no one (see [database.md](database.md#row-level-security)).
> The service-role key bypasses RLS, so only the server-side bot can write.
> The public anon key — which ships in the dashboard's browser bundle — cannot
> forge alerts. Keep `SUPABASE_SERVICE_KEY` server-side only.

### Startup preflight

Before watching blocks, `main()` runs three checks and logs the outcome of
each, so a misconfiguration is obvious immediately rather than per-block:

| Check | On failure |
|-------|------------|
| `getBlockNumber()` | RPC is unreachable — startup throws. |
| `getCode(VAULT_ADDRESS)` | No bytecode at the address — logs a `warn`; the bot still starts (the address may deploy later). |
| `select` from `blocks_checked` | Supabase unreachable — logs a `warn`; the bot still starts. |

A healthy start logs, in order: `RPC connection OK`, `Vault contract verified
on-chain`, `Supabase connection OK`, `Guardian live — watching Base blocks`.

### User-set seeding

After the preflight, `main()` scans the vault's full event history — from
`VAULT_DEPLOY_BLOCK` to the current head — with `discoverUsers`, seeding the
known-user set with every address that has ever deposited, borrowed, or taken
part in a liquidation. The per-user invariants (INV-02, INV-03, INV-06) are
checked against this set; an incremental scan each block keeps it current.

### Lifecycle

`watchBlockNumber` is started with `emitOnBegin: true` (so the first check
happens immediately, not after one interval). `SIGINT` and `SIGTERM` handlers
call the returned `unwatch()` and exit cleanly. A startup crash is caught by
the top-level `main().catch(...)`, logged at `fatal`, and exits non-zero.

---

## `fetcher.ts`

Turns a block number into a [`VaultState`](#typests) snapshot, and discovers
the users that snapshot must cover.

- **Event-driven user discovery.** `discoverUsers` scans the vault's
  `Deposited`, `Borrowed` and `Liquidated` logs between two blocks and returns
  every address that has ever held a position — depositors, borrowers, and
  liquidation beneficiaries. The bot seeds this set from full history at
  startup and tops it up incrementally each block.
- **One RPC round-trip per block.** The aggregate vault reads
  (`totalSupplyAssets`, `totalSupplyShares`, `totalBorrowShares`,
  `totalBorrowed`, `borrowIndex`, `collateralRatio`, `lastAccrualTime`,
  `liquidationBonus`, `MAX_STALENESS`), the oracle's freshness (`lastUpdatedAt`)
  and `price` (for INV-08 / INV-11), the debt asset's `balanceOf`, plus three
  reads (`userSupplyShares`, `userBorrowShares`, `userCollateral`) per discovered
  user, are batched into a single `client.multicall({ allowFailure: false,
  blockNumber, contracts: [...] })`. `allowFailure: false` means any failed
  sub-call rejects the whole call — a partial snapshot is never evaluated.
- **Pinned to `blockNumber`.** Every read is taken at the exact block the
  subscription delivered, so the snapshot is internally consistent.
- **Minimal ABIs.** `VAULT_ABI` declares only the view getters and events the
  bot reads; `ERC20_ABI` declares only `balanceOf`; `ORACLE_ABI` declares only
  `price` / `lastUpdatedAt`. Smaller ABIs, smaller surface.
- `blockTimestamp` is the block's own timestamp, fetched alongside the
  multicall — used for the `alerts.block_ts` column.

---

## `evaluator.ts`

The heart of the project's thesis: a **1:1 mirror** of the Solidity
`invariant_*` functions in `test/invariant/InvariantVault.t.sol`. The property
fuzzed before deployment is the same property monitored after it — and because
the fetcher reads the *exact* per-user positions discovered from vault events,
the share-sum, collateral and uncollateralised-debt checks are genuine 1:1
mirrors, not sampled approximations.

`evaluateInvariants(state, prior)` returns twelve [`InvariantResult`](#typests)
objects in `INV-01`…`INV-12` order. Most `invNN` functions are pure snapshot
checks; the two delta invariants (INV-07, INV-09) also read `prior` — the
previous observation, persisted between runs in `vault_state_previous` — and
short-circuit to PASS when no prior exists. INV-08 reconciles each `Liquidated`
event against the oracle price.

| Fn | Invariant | Check |
|----|-----------|-------|
| `inv01` | Protocol solvency | `cash + totalBorrowed >= totalSupplyAssets` |
| `inv02` | Supply-share integrity | `totalSupplyShares === Σ userSupplyShares` |
| `inv03` | Debt-share integrity | `totalBorrowShares === Σ userBorrowShares` |
| `inv04` | Lender-value floor | `totalSupplyAssets >= totalSupplyShares` |
| `inv05` | Interest-index floor | `borrowIndex >= 1e18` |
| `inv06` | No uncollateralised debt | no account with `userCollateral === 0` holds `borrowShares > 0` |
| `inv07` | Solvency monotonicity (delta) | solvency margin `totalAssets − totalSupplyAssets` never drops vs `prior` |
| `inv08` | No-free-lunch on liquidation | each `Liquidated`: `seized · price · BPS ≤ paid · (BPS + bonus) · WAD` |
| `inv09` | Per-position debt monotonicity (delta) | unchanged `userBorrowShares` ⇒ `userDebt` never drops vs `prior` |
| `inv10` | Debt rounding favours protocol | `Σ userDebt[a] ≤ totalBorrowed` |
| `inv11` | Oracle freshness gate | `blockTimestamp − oracleLastUpdatedAt ≤ MAX_STALENESS` |
| `inv12` | Accrue idempotence | Simulates `accrue()` twice at `blockTimestamp` via `accrue-sim.ts` (Vault.accrue port); second call must be a no-op on `(borrowIndex, totalSupplyAssets, totalBorrowShares, lastAccrualTime)` |

How the per-user checks work:

- **INV-02 / INV-03** sum `supplyShares` (resp. `borrowShares`) across every
  user in the fetched `VaultState.users` array and compare to the on-chain
  aggregate. The user array is the exact set the fetcher discovered from
  `Deposited` / `Borrowed` / `Liquidated` events, so the sum identity is
  evaluated against the real population, not a proxy.
- **INV-06** filters the same user array for any account holding zero posted
  collateral yet non-zero borrow shares; `actualValue` reports the count of
  offending accounts, which must be `0`.
- **INV-09 / INV-10** are likewise evaluated per account over the same real
  user set, so they are exact rather than sampled.

All arithmetic uses native `bigint` (`1_000_000_000_000_000_000n`) — no
floating point, so the maths matches the EVM's exactly.

---

## `router.ts`

Persists results to Supabase. Two exported functions, one rule:

> **A monitor must never crash on its own alert path.** Every database call is
> wrapped in `try/catch`; failures are logged and swallowed. A Supabase outage
> degrades the bot to detect-but-don't-persist — it never takes the daemon down.

### `logAlertToSupabase(supabase, payload, logger)`

Maps each violation in the payload to one row and bulk-inserts them into
`alerts`. `uint256` values (`actualValue`, `boundValue`) are stored as **text**
— they exceed Postgres `bigint` range. `blockNumber` is narrowed to `Number`
for the `bigint`-typed `block_number` column (safe for any realistic block
height). On success it logs the row count; on error it logs and returns.

### `logBlockCheck(supabase, params, logger)`

Inserts exactly one `blocks_checked` row per block — pass *or* fail — recording
`all_passed`, `latency_ms`, and `violations_count`. This is what gives the
dashboard its liveness indicator and latency sparkline. In `bot.ts` it is
called with `void` (fire-and-forget): block-check bookkeeping must never delay
evaluation of the next block.

See [database.md](database.md) for the full column reference.

---

## `types.ts`

Shared interfaces only — no logic.

| Type | Purpose |
|------|---------|
| `InvariantId` | String-literal union `'INV-01'`…`'INV-12'`. |
| `UserPosition` | One account's per-user position: `address`, `supplyShares`, `borrowShares`, `collateral`. |
| `VaultState` | One block's snapshot: the aggregate vault reads, oracle freshness/price, `cash`, the `users` array, `blockNumber`, `blockTimestamp`. |
| `PriorVaultState` | The previous observation the delta invariants (INV-07, INV-09) compare against — persisted in `vault_state_previous`; `null` on a first run. |
| `InvariantResult` | One invariant's outcome: `id`, `name`, `passed`, `actualValue`, `boundValue`, `description`. |
| `AlertPayload` | A bundle of violations plus `blockNumber`, `timestamp`, `detectedAt`, `detectionLatencyMs`, ready to persist. |
| `BotConfig` | Fully-resolved, validated runtime config returned by `loadConfig()`. |

---

## Operational notes

- **Detection latency** = wall-clock ms from *before* the state fetch to
  *after* evaluation. It is dominated by the RPC round-trip; evaluation itself
  is sub-millisecond. It is written to both tables and charted on the dashboard.
- **No historical backfill.** The bot only sees blocks that arrive while it is
  running. To monitor a vault from genesis you would replay past blocks — out
  of scope for the MVP.
- **One vault per process.** `VAULT_ADDRESS` is singular. Monitoring several
  vaults means several processes (or a refactor to a vault list).
- **`npm start` vs `npm run dev`.** `dev` runs the TypeScript directly via
  `tsx watch`. `start` runs the compiled `dist/bot.js`; if `dist/` is stale,
  rebuild with `npm run build` first.

---

## Operational surface — `/healthz`, `/metrics`, circuit breaker

The bot exposes a small HTTP server on `HEALTH_PORT` (default `9090`,
`0.0.0.0`) for ops integration. It uses the Node built-in `http` module — no
new dependency.

### `GET /healthz`

Liveness/readiness probe. Returns **200 OK** with JSON when the bot is
healthy, **503 Service Unavailable** otherwise.

```json
{
  "status": "ok",
  "lastBlockCheckedAt": "2026-05-23T12:34:56.000Z",
  "lastBlockCheckedNumber": 12345678,
  "consecutiveFailures": 0,
  "breakerState": "closed"
}
```

Unhealthy if either:
- `breakerState === "open"` (RPC failures opened the circuit breaker), or
- the last block check is older than `BLOCK_POLL_INTERVAL_MS * 2 *
  MAX_HEALTHY_BLOCKS` (default 120s).

### `GET /metrics`

Prometheus exposition format (`text/plain; version=0.0.4`). Counters:
`guardian_block_checks_total`, `guardian_block_checks_failed_total`,
`guardian_violations_detected_total{invariant_id}`,
`guardian_alert_insert_failed_total`. Gauges:
`guardian_block_check_latency_ms`,
`guardian_consecutive_block_check_failures`,
`guardian_consecutive_insert_failures`, `guardian_circuit_breaker_open`,
`guardian_last_block_checked`.

### RPC circuit breaker

After `BREAKER_OPEN_AT` (default 10) consecutive block-check failures the
breaker opens: the block subscription stops calling `fetchVaultState` and
the bot instead probes a single cheap RPC call (`getBlockNumber`) every
`BREAKER_PROBE_INTERVAL_MS` (default 30 s). Two consecutive successful
probes close the breaker and resume normal operation. Only one probe is in
flight at a time. The breaker prevents the bot from hammering a dead RPC
every block while still recovering automatically.

### DB-insert escalation

Persistent Supabase insert failures (after retries are exhausted) escalate
through the same shared state at the cadence `{1, 5, 25, 100, 500}` — first
failure is loud, subsequent failures stay quiet until a milestone is hit.
Recovery is logged on the first success. `guardian_alert_insert_failed_total`
is incremented separately so dashboards can alarm on dropped alerts vs. lost
liveness rows.

---

## Operational validation and remaining gaps

This is a **portfolio/research reference implementation**, not a production
service. See [the operations runbook](operations.md) for opt-in tracing,
transactional redundant workers, proof commands and hosting requirements.

- **OpenTelemetry:** optional OTLP/HTTP exception spans in the daemon,
  single-pass runner and HA worker. A forced-error integration test verifies
  delivery to a real HTTP receiver and redaction of credential-bearing errors.
  A managed collector/account has not been configured or verified.
- **Mainnet load benchmark:** the [Morpho full-holder benchmark](morpho-full-benchmark.md)
  reads all 77,611 discovered holders of Base cbBTC/USDC at a pinned block,
  checks exact share conservation and commits alerts plus a `blocks_checked` row
  to local PostgreSQL in one transaction: 11,744 ms p50 / 13,876 ms p95 over 25
  samples. It uses a dedicated Morpho detector, not the twelve Guardian Vault
  predicates, and does not time incremental discovery. Smaller earlier runs:
  [sampled detection](morpho-detection-benchmark.md) and
  [read load](morpho-benchmark.md).
- **Scheduled persistence:** `once.ts` uses the same PostgreSQL transaction as HA,
  samples window endpoints after complete contiguous event discovery, and fails
  while behind head. When `lastAccrualTime` and `totalCollateral` prove a window had
  no vault event (`isQuietWindow`), it skips that window's log scan. It requires `DATABASE_URL`; the daemon configuration below
  does not apply to that writer. See [operations](operations.md).
- **Redundancy:** `ha.ts` uses a PostgreSQL transaction advisory lock per vault.
  Alerts, the block row and the prior-state cursor commit together. Two real
  worker processes pass a SIGKILL/standby replay test against PostgreSQL. This
  does not claim cross-region uptime or an externally hosted failover exercise.
- **Hosted monitor:** the scheduled runner, started every 5 minutes by a
  Supabase `pg_cron` job, writes to the restored Supabase project. It checks the latest block per run, not every block. The
  hosted dashboard reads those rows live.
- **Reorganizations:** no canonical block-hash reconciliation. Per-block replay
  requires an archive-capable RPC; a cursor seeded from incomplete user history
  cannot provide complete per-user invariant coverage.

---

## Related documents

- [architecture.md](architecture.md) — where the bot sits among the four layers.
- [contracts.md](contracts.md) — the `Vault` state the bot reads.
- [invariants.md](invariants.md) — the twelve invariants and which layer enforces each.
- [database.md](database.md) — the Supabase tables the bot writes.
- [setup.md](setup.md) — configuring and running the bot.
</content>
