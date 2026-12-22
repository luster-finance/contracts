# Luster gacha and marketplace indexer

The Web API can read pool state, published odds, remaining prizes, draw results and wallet inventory from one HTTP service. Solana RPC supplies confirmed blocks. Bun projects successful instructions and Anchor events into SQLite on persistent disk. A committed block wakes SSE subscribers. The same process serves reads and streams, so an update is queryable before its notification arrives. [Architecture, costs and rollout](../docs/INDEXING.md)

MagicBlock draw records include the signed queue, acceptance output, replay rule, purchase snapshot and terminal payment. See the [draw protocol](../docs/MAGICBLOCK.md).

## Run

Install Bun 1.4.4 and run `bun install --frozen-lockfile` at the repository root. Set the expected genesis hash independently of the RPC URL. Set `INDEXER_START_SLOT` to the earliest initialization for the current deployment and use a fresh database. Use a full-history endpoint with transaction logs and inner instructions available back to that slot.

```sh
mkdir -p .demo/indexer
INDEXER_RPC_URL="$ARCHIVE_RPC_URL" \
INDEXER_GENESIS=EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG \
INDEXER_START_SLOT="$INITIALIZATION_SLOT" \
INDEXER_DB=.demo/indexer/draws.sqlite bun indexer/main.ts
```

The process binds to `127.0.0.1:8080`. Set `INDEXER_HOST` and `INDEXER_PORT` for a private network. Run one supervised writer with a local filesystem supporting SQLite locks. A second writer on the same database path fails at startup. The Web server should proxy this private origin over TLS with buffering and caching disabled for SSE. Keep the RPC credential on the indexer. The service has no signing key.

`GET /health` reports HTTP 200 when the index is within eight slots of the sampled RPC tip, a successful pass ran in the previous ten seconds, and the RPC tip advanced in the previous fifteen seconds. Reads and new streams return 503 while catching up. Failed polls back off from 250 ms to ten seconds. Monitor readiness, process restarts, persistent-disk capacity and the gap between RPC and indexed slots.

## Web contract

Import the TypeScript types from [model.ts](model.ts). Each successful query returns `Snapshot<T>` with `{head, finalized, cursor, data}`. Each head contains a slot and block hash. The data reflects `head`. A change at or below `finalized.slot` is durable. A query and its stream cursor are read in the same synchronous request. Monetary amounts, chain u64 configuration values and prices are decimal strings in the mint's smallest units.

| GET path | Type of `data` | Meaning |
| --- | --- | --- |
| `/pools`, `/pools/{pool}` | `Page<PoolView>`, `PoolView` | Availability, reservations, settlements, capacity, configured ticket price and fixed ECVRF admission |
| `/pools/{pool}/odds` | `TierOdds[]` | Tier weights over unsettled escrow stock as numerator/denominator. Empty tiers contribute zero. A zero denominator means empty pool. Each available prize has a probability of `numerator / (denominator × remaining)` for the next draw when all prior reservations are resolved. An unresolved FIFO head can still receive a prize shown as available. |
| `/pools/{pool}/tiers`, `/pools/{pool}/prizes`, `/pools/{pool}/remaining-prizes` | `Page<Tier>`, `Page<Prize>`, `Page<Prize>` | Registry and remaining draw inventory. |
| `/recent-draws?limit=10`, `/pools/{pool}/draws` | `Draw[]`, `Page<Draw>` | Latest reservations across pools and pool history |
| `/draws/{receipt}` | `Draw` | Buyer, payment, request slot, randomness, result, settlement and payment claim |
| `/users/{wallet}/pulls`, `/users/{wallet}/inventory` | `Page<Draw>`, `Page<Prize>` | Purchase history and currently held indexed assets, including subsequent Core transfers and burns |
| `/buybacks/{receipt}`, `/refunds/{receipt}` | `Redemption` | On-chain payout or refund entitlement. For ECVRF and MagicBlock draws, `draw.signature` and `draw.updatedSlot` identify the draw outcome, and `draw.claim.signature` and `draw.claim.slot` identify the separate payment transaction. The ECVRF and MagicBlock buyback rows carry their own transaction in `signature` and `slot`. ORAO rows retain the last event signature. |

Each entity also supports `/{plural}` and `/{plural}/{id}` for pools, tiers, prizes, draws, buybacks, refunds and users. Prize IDs are Core asset addresses. Tier IDs are `{pool}:{0..3}` or `{pool}:uniform`. Pages accept `limit` (1–100, default 50) and `after` (the previous page's `next`). Pages use ascending IDs. Each page is a current snapshot. Restart a multi-page read after a rollback or relevant changes. Unknown IDs return 404 and invalid limits/cursors return 400.

```sh
base=http://127.0.0.1:8080
pool=EUr22n9XtnfKPqJoZCQNj4W1fLQ3TEY5QHpWQ3t9svsr
curl -fsS "$base/pools/$pool/odds"
curl -fsS "$base/draws/BkX7XsGjo89w4eD96Vc3d3RCJDKB3NLxkWdYA5soHea4"
cursor=$(curl -fsS "$base/pools/$pool" | jq -r .cursor)
curl -N "$base/stream?cursor=$cursor"
```

### Fixed ECVRF admission

Read `pool.ecvrfAdmission?.open === true` from the pool detail or list to enable fixed ECVRF purchases. The optional field is available on fixed inventory responses from this version of the indexer. A missing field from an older deployment leaves fixed ECVRF availability unknown. Weighted pools retain their existing admission fields. `PoolView.open` retains its existing behavior for current clients, and the odds endpoint still returns an array.

`FixedEcvrfAdmission` carries `open: true` with `reason: null`, or `open: false` with the first applicable reason below.

| `reason` | Pool state at `head` |
| --- | --- |
| `unconfigured` | The fixed pool has no ECVRF configuration. |
| `unsealed` | Seeding is incomplete. |
| `soldOut` | No unawarded prize remains. |
| `pending` | An admitted ticket still occupies the FIFO queue. This includes pending and fulfilled tickets from ECVRF, MagicBlock or ORAO until delivery or a supported timeout refund. |

The indexer derives the unresolved queue count as `requested - (refunded ?? 0) - settled`. A supported timeout refund frees its queue position without consuming an asset. Refresh after a `pool` update, rollback or reset. The pool state is advisory at the indexed head. A competing request or a stale quote can still cause the chain to reject a purchase.

`close_fixed_oracle_requests` leaves indexed state unchanged. `PoolView.open` stays the same after it, although the chain then rejects new fixed ORAO and MagicBlock requests.

### Marketplace reads

All routes use the same snapshot, pagination and fork semantics as draws. Sale and activity IDs sort by slot, transaction index and event position, in ascending chain order. Filter monetary queries by mint. SOL is `11111111111111111111111111111111`. Amounts and Unix timestamps are decimal strings. [Program events and design IDs](../docs/MARKETPLACE.md)

| GET path | Type of `data` | Behavior |
| --- | --- | --- |
| `/market` | Current config or null | Current admin, fee, treasury, allowed payment mints and pause state |
| `/listings?asset=…`, `/listings?collection=…&tier=…&mint=…` | `Page<Listing>` | Executable orders by indexed terms. Tier uses the machine's `pool:tier` ID if registered. A pause or removed currency hides orders. Clock expiry is applied as timestamped blocks arrive. |
| `/floor?collection=…&tier=…&mint=…` | `Listing \| null` | Cheapest active listing in the required mint. Comparisons preserve all u64 digits. |
| `/offers?asset=…`, `/offers?collection=…`, `/offers?wallet=…` | `Page<Offer>` | Active offers. For collection-wide bids, check `collectionBid` and `target`. For item bids, collection is available when previously observed at creation of the offer. |
| `/sales?asset=…`, `/sales?design=…&mint=…` | `Page<Sale>` | Settled sales with price, fee, royalty, wallets, signature and time. Includes accepted offers. Fee and royalty are gross allocations, including any buyer share retained on a direct purchase. |
| `/price-history/coin/{asset}?mint=…`, `/price-history/design/{design}?mint=…` | `PriceHistory` | `sales.items` is the chart series. If the selected currency has no sales, `references` contains machine-declared values labelled `declared-value` in that mint. A design may have different reference values for its constituent assets. |
| `/users/{wallet}/activity` | `Page<WalletActivity>` | Listings, updates, returns, bids, cancellations, acceptances and fills involving the wallet |
| `/listings/{order}`, `/offers/{order}`, `/sales/{id}` | `Listing`, `Offer`, `Sale` | Details, including inactive orders. Reusing a PDA replaces its detail entry. Activity retains previous lifecycles. |

Use `sales.next` or `nextReference` as `after` on the same price-history route. A reference is a horizontal guide in the machine's currency. An unknown declared value produces an empty array. A per-design reference requires an observed association between the asset and that design. Filter a Luster collection using its verified public key. A display name alone does not establish issuer identity.

```sh
base=http://127.0.0.1:8080
sol=11111111111111111111111111111111
curl -fsS "$base/listings?collection=$collection&tier=$pool:0&mint=$sol"
curl -fsS "$base/floor?collection=$collection&mint=$sol"
curl -fsS "$base/offers?asset=$asset"
curl -fsS "$base/price-history/coin/$asset?mint=$sol"
curl -fsS "$base/users/$wallet/activity?limit=20"
```

The existing `/stream` publishes `listing`, `offer`, `sale`, `activity`, `identity` and `market` keys. Refresh active books after a `market` change. Expiry updates and chain rollbacks use the same feed. Recorded marketplace fixtures cover the pinned local validator's actual instruction and event bytes.

### Live updates

Read the initial snapshot, then open `/stream?cursor={snapshot.cursor}`. SSE frames use a monotonic database sequence for `id`. Reconnect with `Last-Event-ID` (takes precedence) or the last consumed cursor. Each `update` carries a `StreamChange` containing changed entity IDs. Refresh affected detail pages and lists, including inventory lists after a prize owner change. One example frame is shown below.

```text
id: 201
event: update
data: {"cursor":201,"slot":531163494,"action":"update","keys":{"draw":["BkX7XsGjo89w4eD96Vc3d3RCJDKB3NLxkWdYA5soHea4"]}}
```

A `rollback` invalidates all cached state above its slot. Refetch active snapshots even when `keys` is empty. The feed retains the last 10,000 changed-block or rollback notifications. A cursor outside the replay window receives `event: reset` and the stream closes. Close the old EventSource, take a new snapshot and subscribe with its cursor. Omit the cursor only for a tail-only subscription. Each process start, including one from a restored backup, begins a new cursor generation above every earlier cursor. Any cursor from before the start receives `reset`, so a subscriber never replays across a database it has not seen. A slow subscriber reads bounded batches and can recover using the same reset path.

### Result lifecycle

- ECVRF rows use `provider: "ecvrf"`, `replayRule: "ecvrf-1"` and `ecvrf: { admission, candidates, settlement }`. The indexer reconstructs historical candidates at admission and verifies the proof before accepting delivery. Settlement remains null for pending and refunded tickets. It stays available after payment claim and buyback. Use the response's finalized floor and load matching chain receipts before displaying a verified result. When the full historical map is missing, SDK callers can verify the finalized award and report the full candidate list as unavailable. Backfill from pool creation to reconstruct weighted candidate assets. [Purchase lifecycle](../docs/LUS-97-design.md#web-purchase-lifecycle) · [Field schema and SDK verification](../docs/LUS-97-design.md#proof-wire-format-version-1)

- An inventory reservation starts at `pending`. The ORAO quorum's `Fulfill` event sets `fulfilled` and exposes the 64-byte output as hex. FIFO determines which coins are still available. The indexer predicts the asset once all preceding outputs are known. `settled` records the escrow transfer. Individual oracle responses never reveal a winner.
- A LUS-42 machine accepts one pending ticket. The locked registry and weights determine the tier and position as soon as ORAO fulfills. The buyback offer follows the on-chain award. Ticket states include `refunded` and `boughtBack`. A timeout refund and the buyer claiming escrow are separate transactions. The indexed event layouts are pinned to the [producer IDL](../client/idl/gacha.json).

## Verification

`bun test indexer` exercises recorded Devnet transactions, IDL-encoded weighted event fixtures, atomic failure, cursor replay, restart, rollback and finalized history. The three Devnet JSON files are RPC `getTransaction` responses for the first recorded inventory reservation, ORAO quorum and settlement in the [recorded draw](../client/inventory-first-draw.json). The weighted fixture consists of synthetic Anchor/Borsh event bytes encoded against the linked IDL.

`just verify` builds the contracts, boots the ephemeral validator and starts the actual indexer with an empty database. The inventory suite subscribes over HTTP, confirms two ORAO transactions in reverse queue order and checks the indexed output before settlement. It compares 100 purchases, two settled assets, payment amount and remaining inventory to the validator run. Its latency measurement starts when the submitting client observes RPC confirmation and ends when the subscriber receives the update and verifies the draw GET. See CI output for both samples.
