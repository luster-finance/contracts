# Settlement worker

`luster-settler` settles fixed-pool purchases paid in SOL. Web reserves each purchase through a Service Binding before it signs the quote. The worker has no route, no `workers.dev` address and no preview URL. [File map](STRUCTURE.md#fixed-pool-settlement-off-chain)

It decides nothing by the price of a purchase. The first Devnet price is 120,000 lamports.

## Interface for web

Bind `SETTLER` to service `luster-settler`, entrypoint `SettlerEntrypoint`. Copy the types from [settler/api.ts](../settler/api.ts). Treat an exception or a timeout like `unavailable`, and sign a quote only after `reserved`.

| Answer | When |
| --- | --- |
| `open`, `reserved` | The pool accepts a purchase. |
| `stopped`, `late` | A settlement landed 73 or more slots after its purchase. |
| `stopped`, `refunded` | A purchase missed its deadline and was refunded. |
| `stopped`, `limit` | A transaction failed too often, an operator set `MANUAL_STOP`, or the RPC requests of the day cannot carry one more purchase. |
| `stopped`, `funds` | The fee payer holds less than 329,600 + 30,000 × (open reservations + unfinished tickets + 1) lamports. It opens again by itself after a top-up. |
| `unavailable` | The RPC, a setting or an argument is unusable, or a purchase is unconfirmed after more than 72 slots. |

A reservation needs an expiry at most 120 seconds ahead and ends 30 seconds after it. A purchase and its reservation both count until then.

The 30,000 lamports cover two transactions each for settlement, refund and claim at 5,000 lamports. If you raise the priority fee, change `PURCHASE_RESERVE` in [settler/guard.ts](../settler/guard.ts) to 6 × (5,000 + `PRIORITY_FEE_MAX_LAMPORTS`). The worker does not start with a unit price above 0 and a smaller reserve.

## Settings

Secrets:

| Name | Value |
| --- | --- |
| `ECVRF_PROVER_SEED` | 32-byte seed in lowercase hex. It signs nothing on chain. |
| `SETTLER_FEE_PAYER_KEY` | Base58 secret key, or the JSON array of a keypair file. |
| `SOLANA_RPC_URLS` | One or more RPC URLs separated by spaces or lines. The first one settles. [Accepted forms](#rpc-urls) |

Variables in [settler/wrangler.jsonc](../settler/wrangler.jsonc):

| Name | Value |
| --- | --- |
| `SOLANA_GENESIS_HASH` | The worker signs nothing for another cluster. |
| `ECVRF_DEPLOYMENT_ID`, `ECVRF_PUBLIC_KEY` | The values registered with `configure_ecvrf`, in hex. |
| `SETTLER_FEE_PAYER_ADDRESS` | Must match the stored key. |
| `CHECK_RPC_URLS` | Keyless RPC URLs that only compare the slot hash. |
| `RPC_NAMES` | One published name for each URL, secrets first. With one RPC, records say `single-source` and never `match`. |
| `RPC_DAILY_REQUESTS` | Required, now 5,000. Requests to one RPC in one UTC day. |
| `PRIORITY_FEE_UNIT_PRICE` | Micro-lamports per compute unit. Defaults to 0. |
| `PRIORITY_FEE_UNIT_LIMIT` | Compute units requested with a priority fee. Defaults to 200,000. |
| `PRIORITY_FEE_MAX_LAMPORTS` | Required, now 0. Limit for one transaction. |
| `PRIORITY_FEE_DAILY_LAMPORTS` | Required, now 0. Limit for one UTC day. After it, transactions go out without a priority fee. |
| `RESUME_STOP`, `MANUAL_STOP`, `REFUND_DRILL`, `PROVER_CHECK` | Described below. Empty means off. |

An empty or wrong required setting refuses reservations and logs `invalid-setting` with its name.

### RPC URLs

The URL of every request can appear in Cloudflare's logs and traces. `redact_query_string` removes only its query.

| Form | Handling |
| --- | --- |
| `https://<name>.quiknode.pro/<key>/` | The key moves to the `x-token` header, and requests go to the URL without it. |
| `https://<host>/?api-key=<key>` | Sent as it is. The query is redacted. |
| Another provider with a key-like word in the path | Refused. The worker does not start with it. |

Requests fail on a redirect, so a key never reaches another host. This needs the `fetch_redirect_error` flag until the compatibility date is 2026-12-22 or later.

### Daily RPC requests

Every request counts for its RPC, also after a 429 or a timeout, and the count survives a restart. New reservations stop when fewer than 200 × (open reservations + unfinished tickets + 1) requests are left. Accepted purchases continue past the limit. The pool opens again at midnight UTC, unless a numbered stop is active.

A refund with its claim and record needs about 77 requests, counted in [refund.harness.ts](../settler/refund.harness.ts). Watching one reservation adds up to 40. The rest of the 200 is left for retries.

## First deployment

1. Deploy the worker. Without its secrets it refuses every reservation.
2. Run `bun scripts/settler-secrets.ts ECVRF_PROVER_SEED SETTLER_FEE_PAYER_KEY`. It checks the Devnet genesis hash, stops if a secret already exists, passes each value to Wrangler on standard input and prints only names and public keys. Keep those lines.
3. Store `SOLANA_RPC_URLS`. A public Devnet URL works first and can be replaced later.
4. Set `PROVER_CHECK` to a new number and deploy. Within ten minutes the worker logs `prover-check` with a public key and a proof. Run `bun scripts/verify-prover-check.ts <public key> <number> <proof>`. The check needs no pool and cannot prove the input of a draw.
5. Register that public key with `configure_ecvrf`. This cannot be undone.
6. Fill in the remaining variables, fund the fee payer and deploy again.
7. Before the real RPC key is stored, put a dummy key into the URL, in the form of the chosen provider, and confirm that neither the logs nor the traces in the Cloudflare dashboard show it. The local tests cover only what the worker writes itself.

Bucket `luster-ecvrf-checks` holds the public files. `ecvrf-checks/` contains one record per draw and is never overwritten. Give that prefix an R2 bucket lock. `settler-state/` contains the state file of the pool and is replaced, so leave it unlocked.

## Automatic stop and resume

A stop refuses new reservations and survives restarts. Purchases that were already accepted continue to their settlement, or to their refund and claim. A settlement after 49 to 72 slots only logs `slow-settlement`.

Each incident has a number, a reason, a time and a ticket. All four appear in the log line `stopped` and in the state file.

1. Read the incidents in `settler-state/<genesis hash>/<program>/<pool>.json`.
2. Find the cause. Compare the ticket's record in `ecvrf-checks/`.
3. Set `RESUME_STOP` to the number of the latest incident and deploy.
4. Confirm that the state file shows `open`, at the latest after ten minutes.

An older number resumes nothing, so an incident that you have not read cannot be skipped. The number may stay in the configuration, because the next incident gets another one. Resuming a `limit` incident also lets its ticket try again. No key of the program's administrator is involved.

The request limit is not an incident. It appears as `requestLimitSince` in the state file and as `request-limit` in the log, and it needs no resume.

`MANUAL_STOP` set to `1` stops reservations until it is empty again. An automatic stop stays in place either way.

## Refund drill

`REFUND_DRILL` is `<number>:<buyer>`. The worker withholds the settlement of the first purchase that this buyer makes after the setting is deployed. The refund, the claim and the automatic stop then work as usual.

The drill exists to rehearse what a buyer sees when a settlement does not arrive, which cannot be caused reliably from outside. It also shows that the operator can withhold a settlement. Use it only for that rehearsal on Devnet. The worker does not start with this setting on another public cluster. The log line `refund-drill` and the field `drill` of the public record name the ticket. Each number works once, also after a restart.

## Lost or leaked keys

No copy of the prover seed is kept. The owner decided this, because a copy could compute draws in advance.

| Event | Effect | Steps |
| --- | --- | --- |
| Prover seed lost | Every later purchase is refunded. The registered public key cannot be replaced. | Set `MANUAL_STOP`. Open purchases refund themselves. Provision a new program ID and pool with a new seed. |
| Prover seed leaked | Its holder can compute a result once the admission slot closes, and with a colluding block producer can choose one. It moves no asset and signs no quote. | Set `MANUAL_STOP` and let open purchases settle. Then delete the secret and provision a new program ID and pool. |
| Fee payer key lost | Settlements and refunds stop. Anyone can still refund and claim, because neither needs the buyer or the operator. | Set `MANUAL_STOP`. Store a new key under the same name, update `SETTLER_FEE_PAYER_ADDRESS`, fund it and deploy. |
| Fee payer key leaked | Its balance can be stolen. Prizes and refunds go to the addresses on the ticket. | As above. Move the remaining balance first. |
| RPC key leaked | Someone else uses the quota. | Replace the key at the provider and store the new URL. |

The settlement of a purchase must happen within 96 slots, so a purchase that is open during any of these steps may end as a refund.

## Checks

`bun run test:settler` runs the bundled worker in `workerd` with a stand-in for web and for the RPC. It carries the recorded purchase through a settlement and through a refund drill, and covers the alarm, a restart that keeps the storage, the conditional R2 write and the log lines. `scripts/wrangler-local.sh` keeps Wrangler's files inside `.demo/`. After a change to `settler/wrangler.jsonc`, run `bun run generate:settler-types`.

The label `measure-settlement` on a pull request measures the slots from purchase to settlement on local validators. [Conditions and limits](../scripts/settlement-slots.ts)
