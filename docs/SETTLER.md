# Settlement worker

`luster-settler` settles fixed-pool purchases paid in SOL and sends the principal of finalized wins to the treasury recorded in each ticket. It publishes a proof of every finished draw. After [the program update of LUS-162](#turn-on-the-returns) it also closes the two accounts of each purchase, which [returns their storage deposit to the buyer](#returned-deposits). Web reserves each purchase through a Service Binding before it signs the quote. The worker has no route, no `workers.dev` address and no preview URL. [File map](STRUCTURE.md#fixed-pool-settlement-off-chain)

Everyone can request a quote, so unused reservations must not close the pool. [What reservations hold back](#what-reservations-hold-back) lists the limits that remain.

It decides nothing by the price of a purchase. The first Devnet price is 120,000 lamports.

## Interface for web

`requestId` names one purchase: the first 16 bytes of the digest of its ticket address, as 32 lowercase hexadecimal digits. Different quotes for one ticket therefore share one reservation.

Bind `SETTLER` to service `luster-settler`, entrypoint `SettlerEntrypoint`. Copy the types from [settler/api.ts](../settler/api.ts). Treat an exception or a timeout like `unavailable`, and sign a quote only after `reserved`.

| Answer                | When                                                                                                                                                                                                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open`, `reserved`    | The pool accepts a purchase.                                                                                                                                                                                                                                         |
| `stopped`, `late`     | A settlement landed 73 or more slots after its purchase.                                                                                                                                                                                                             |
| `stopped`, `refunded` | A purchase missed its deadline and was refunded.                                                                                                                                                                                                                     |
| `stopped`, `limit`    | A transaction failed too often, an operator set `MANUAL_STOP`, or the RPC requests of the day cannot carry one more purchase.                                                                                                                                        |
| `stopped`, `funds`    | The fee payer holds less than [the required balance](#what-reservations-hold-back). It opens again by itself after a top-up or when reservations end.                                                                                                                |
| `unavailable`         | The RPC, a setting or an argument is unusable, the RPC serves no transaction history, the pool registered another deployment ID or prover key, or a purchase is unconfirmed after more than 72 slots. Also for a new `requestId` after 30 others in the same minute. |

A reservation needs an expiry at most 120 seconds ahead and ends 30 seconds after it. A purchase and its reservation both count until then.

The limit of 30 counts all buyers together from the start of each minute, and a restart keeps it. A repeated `requestId` is not counted again. One buyer who uses all 30 keeps others from getting a quote, so web's limits per buyer and per IP address must be much lower.

After a failed read, calls answer `unavailable` for three seconds without another one. Reservations share one balance for five minutes. The slot is read only when the last reading cannot show whether a purchase is older than 72 slots.

`status` can be called by everyone, and an idle Durable Object loses its memory. It therefore uses saved reads: the balance for five minutes, and the check of the cluster, the pool and the history for ten. An RPC that fails can thus still show as `open` for that time. A reservation never relies on them. While its process runs, it reuses a balance for five minutes and the check for ten. A top-up therefore shows after five minutes at most. When a read fails, it answers `unavailable`. If only the history stops, new reservations thus end within ten minutes, and accepted purchases continue. After repeated failures the pause of `status` doubles up to one minute. A deployment with another RPC, fee payer, cluster, deployment ID or prover key discards the saved reads.

The 30,000 lamports cover two transactions each for settlement, refund and claim at 5,000 lamports. If you raise the priority fee, change `PURCHASE_RESERVE` in [settler/guard.ts](../settler/guard.ts) to 6 × (5,000 + `PRIORITY_FEE_MAX_LAMPORTS`). With a unit price above 0 and a smaller reserve, reservations are refused and nothing is settled. Refunds and claims continue.

## What reservations hold back

The contract accepts a purchase only after the previous one was settled or refunded. However many quotes are open, only some of them can still become purchases, so the reserve has an upper limit. The values are in [settler/guard.ts](../settler/guard.ts).

| Step                                          | Value                                                 |
| --------------------------------------------- | ----------------------------------------------------- |
| Time in which an open quote can be accepted   | 120 seconds, and 30 more for different clocks         |
| Passes in that time, at least 3 seconds apart | 150 ÷ 3 + 1 = 51                                      |
| Transactions                                  | One for each pass, and all 6 of the last purchase: 57 |
| Fees for all reservations                     | at most 57 × 5,000 = 285,000 lamports                 |
| RPC requests for all reservations             | at most 51 × 50 + 200 = 2,750                         |

- **Required balance:** 329,600 + the smaller of 30,000 × (open reservations + 1) and 285,000 + 30,000 × unfinished tickets.
- **Required requests:** the smaller of 200 × (open reservations + 1) and 2,750, + 200 × unfinished tickets.

One settled purchase makes 50 requests, counted in [settlement.harness.ts](../settler/settlement.harness.ts) with a lost send and the reads of a start. One of them reads the transaction of the winner's claim for the public record. The claim itself [counts separately](#winner-proceeds).

**Condition.** A slot takes at least 188 ms. A refund then occupies the pool for at least six passes and costs at most six transactions, so it is never dearer for its time than settlements. Devnet has about 250 ms. On a cluster with shorter slots, raise the reserve first. [worst-case.test.ts](../settler/worst-case.test.ts) runs the real settler against settlements, failures and refunds in several orders. It passes at 188, 250 and 400 ms. At 100 ms, refunds cost more than the reserve.

### Fees of one purchase

| Course                               | Lamports                             |
| ------------------------------------ | ------------------------------------ |
| Settled at once                      | 5,000                                |
| Refunded without a landed settlement | 10,000, for the refund and the claim |
| Most expensive                       | 30,000, for two transactions each    |

A settlement that expires without a readable status counts as paid. After two, only the refund follows. A refund or buyer claim that expires is repeated, because lost sends alone must not hold back the buyer's money. The contract allows a refund while the ticket is pending and a claim while it is unclaimed. If another sender finishes first, the worker observes the completed state.

**Remaining risk.** If the RPC keeps reporting a false preflight, the transactions fail on chain and their status stays unreadable, each repeat costs a fee. The wait between them doubles from 10 seconds to 10 minutes, so this costs up to 65,000 lamports in the first hour and 710,000 in 24 hours, by calculation. The 500,000 lamports above the minimum would last about 17 hours. This is accepted on Devnet: nothing is paid twice, new purchases are refused meanwhile, and anyone can send the refund and the claim. Decide again before another cluster.

### Purchases from a full balance

The approved balance is 829,600 lamports. The pool accepts this many purchases before it answers `funds`, if each is settled at once:

| Situation                                             | Required balance | Purchases |
| ----------------------------------------------------- | ---------------- | --------- |
| One at a time, and the previous reservation has ended | 359,600          | 95        |
| The previous reservation is still open                | 389,600          | 89        |
| Many open reservations and one unfinished purchase    | 644,600          | 38        |

A refund without a landed settlement costs as much as two settlements, and the most expensive one as much as six. The first refund also stops the pool until an operator resumes it. Accepted purchases continue after `funds`.

### Balance

Below 644,600 lamports, the log shows `balance-warning` with the balance whenever a new value is read. From a full balance, that is after 38 settlements. With many open reservations and one unfinished purchase, the pool stops at the same value. With one purchase at a time, 57 more are accepted. `low-balance` appears only when the pool stops. Neither reaches anyone by itself, so look at the log or read the balance: `solana balance <SETTLER_FEE_PAYER_ADDRESS> -u devnet`. With one purchase at a time, (balance − 359,600) ÷ 5,000 + 1 more purchases are accepted, rounded down.

To top up on Devnet, up to 829,600 lamports. **Do not repeat it without the owner's approval.**

1. A person requests SOL at [faucet.solana.com](https://faucet.solana.com/) for a wallet of their own and sends only the missing amount. The page allows two requests every eight hours. Its amount for one request and any daily limit are not confirmed.
2. Read the balance again, and confirm that `status` answers `open`. This can take five minutes. No deployment or resume is needed.

An airdrop from the RPC does not work: the public Devnet RPC refused it with HTTP 410 on 2026-12-23.

Do not send the faucet's full amount to the fee payer. A leaked key could then lose more than approved.

## Settings

Secrets:

| Name                    | Value                                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------------- |
| `ECVRF_PROVER_SEED`     | 32-byte seed in lowercase hex. It signs nothing on chain.                                             |
| `SETTLER_FEE_PAYER_KEY` | Base58 secret key, or the JSON array of a keypair file.                                               |
| `SOLANA_RPC_URLS`       | One or more RPC URLs separated by spaces or lines. The first one settles. [Accepted forms](#rpc-urls) |

Variables in [settler/wrangler.jsonc](../settler/wrangler.jsonc):

| Name                                                         | Value                                                                                                                                                                                  |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SOLANA_GENESIS_HASH`                                        | The worker signs nothing for another cluster.                                                                                                                                          |
| `ECVRF_DEPLOYMENT_ID`, `ECVRF_PUBLIC_KEY`                    | The values registered with `configure_ecvrf`, in hex.                                                                                                                                  |
| `SETTLER_FEE_PAYER_ADDRESS`                                  | Must match the stored key.                                                                                                                                                             |
| `CHECK_RPC_URLS`                                             | Keyless RPC URLs that only compare the slot hash.                                                                                                                                      |
| `RPC_NAMES`                                                  | One published name for each URL, secrets first. With one RPC, records say `single-source` and never `match`.                                                                           |
| `RPC_DAILY_REQUESTS`                                         | Required. Requests to one RPC in one UTC day. The value is only in `settler/wrangler.jsonc`. [Effect](#daily-rpc-requests)                                                             |
| `PRIORITY_FEE_UNIT_PRICE`                                    | Micro-lamports per compute unit. Defaults to 0.                                                                                                                                        |
| `PRIORITY_FEE_UNIT_LIMIT`                                    | Compute units requested with a priority fee. Defaults to 200,000.                                                                                                                      |
| `PRIORITY_FEE_MAX_LAMPORTS`                                  | Required, now 0. Limit for one transaction.                                                                                                                                            |
| `PRIORITY_FEE_DAILY_LAMPORTS`                                | Required, now 0. Limit for one UTC day. After it, transactions go out without a priority fee.                                                                                          |
| `RESUME_STOP`, `MANUAL_STOP`, `REFUND_DRILL`, `PROVER_CHECK` | Described below. Empty means off.                                                                                                                                                      |
| `PROOF_PUBLIC_URL`                                           | The address of web in front of the key `ecvrf-proofs/…`, now empty: `https://testnet.luster.finance/`. While it is empty, the worker saves the proofs of new draws and publishes none. |
| `CLOSE_TICKETS`                                              | `off`, `allowlist` or `all`. Empty means `off`. [Order of the switch](#turn-on-the-returns)                                                                                            |
| `CLOSE_TICKET_PURCHASES`                                     | For `allowlist`: the signatures of the purchases to close, separated by spaces or commas.                                                                                              |

A wrong value in one of the last three only turns the returns off, and `invalid-setting` names it. `CLOSE_TICKETS` other than `off` is also wrong without a `PROOF_PUBLIC_URL`. Purchases, settlements and refunds continue.

Any other wrong setting is logged as `invalid-setting` with its name, and reservations are refused. What happens to accepted purchases depends on the setting:

| Wrong setting                                                          | Accepted purchases                                        |
| ---------------------------------------------------------------------- | --------------------------------------------------------- |
| `SETTLER_FEE_PAYER_KEY`, `SOLANA_RPC_URLS`, `SOLANA_GENESIS_HASH`      | Nothing is sent until it is fixed.                        |
| Any other one of those, also a typo in `MANUAL_STOP` or `REFUND_DRILL` | Refunded and claimed after the deadline, and not settled. |

### RPC URLs

The URL of every request can appear in Cloudflare's logs and traces. `redact_query_string` removes only its query.

| Form                                              | Handling                                                                                                               |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `https://<name>.quiknode.pro/<key>/`              | The key moves to the `x-token` header, and requests go to the URL without it.                                          |
| `https://<host>/?api-key=<key>`                   | Sent as it is. The query is redacted.                                                                                  |
| Another provider with a key-like word in the path | Refused. In `SOLANA_RPC_URLS` nothing is sent until it is fixed. In `CHECK_RPC_URLS` only refunds and claims continue. |

QuickNode is the only supported provider with its key in the path. The check does not recognize every key, such as one with fewer than eight characters. Use a different host for every URL. A second URL of the same host is reported as a fault of `CHECK_RPC_URLS`.

The worker shares its QuickNode account with web. Both stop when the free period ends, so replace the RPC before that. To change it, run `W secret put SOLANA_RPC_URLS` and enter the new URL at the prompt. Accepted purchases continue without a gap. For another provider, also change its name in `RPC_NAMES` and run `W deploy --no-experimental-provision`, or the public records keep the old name. Then confirm that `status` answers `open`.

Requests fail on a redirect, so a key never reaches another host. This needs the `fetch_redirect_error` flag until the compatibility date is 2026-12-22 or later.

### Daily RPC requests

Every request counts for its RPC, also after a 429 or a timeout, and the count survives a restart. New reservations stop when fewer than [the required requests](#what-reservations-hold-back) are left. Accepted purchases continue past the limit. The pool opens again at midnight UTC, unless a numbered stop is active. The count belongs to the name in `RPC_NAMES`, so a new name starts at 0 on the same day.

To change the limit, edit `RPC_DAILY_REQUESTS` and run `W deploy --no-experimental-provision`. Below 2,750 the pool still opens, with room for fewer reservations at once. Below 200 it never opens.

| Use                                                                         | Requests to the settling RPC                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No buyers                                                                   | about 230 a day, from the cron run every ten minutes and the scan for refunds every 50 minutes                                                                                                                                                                                                                                                                                                   |
| `status` alone, called all day at any interval, such as by a page left open | at most about 870 more: a balance every five minutes, and four requests every ten minutes for the check. If the first read of the check fails all day, about 1,450. If only the history is unreadable, each repeat takes four requests: about 5,800 with a call every five seconds, as web makes them, or 6,150 a day together with the row above. With one every 11 seconds, it is about 5,250. |
| One quote that is not used                                                  | about 45, because the pool is read every three seconds for 150 seconds. Fewer once [the share of the day](#unused-reservations) is spent                                                                                                                                                                                                                                                         |
| One purchase with its reservation                                           | about 95. A refund needs about 75 instead of 50, counted in [refund.harness.ts](../settler/refund.harness.ts).                                                                                                                                                                                                                                                                                   |
| Reservations without a gap, all day                                         | about 4,200 a day together with the first two rows. Up to about 300 more if they come in groups with pauses. About 7,000 if the feed never connects                                                                                                                                                                                                                                              |

These are calculated, except for the counts of one settlement and one refund. On the deployed worker, an hour with one unused reservation every 100 seconds took 1,262 requests, and one purchase 76 to 84. Both were measured on 2026-12-23 with the version before LUS-184. The limit is therefore reached by about (limit − 430) ÷ 95 separate purchases.

#### Winner proceeds

When a settlement is final, the worker sends one `ClaimPayment` for the ticket. The proceeds go to the treasury that the ticket saved at its purchase, also after the configured treasury has changed. If somebody else claimed first, the finalized ticket ends the work.

A purchase and a refund always come first. A winner's claim waits in its own queue with its own alarm time, and does not count as an unfinished purchase. The worker sends it only if all of these hold:

- **Requests of the day.** The requests used so far + 8 for this pass + 2,750 for reservations + 200 for each unfinished purchase or waiting refund + 9,847 × the rest of the UTC day fit into the 10,000. The 9,847 are the largest day in [the table below](#unused-reservations): pauses, 48 purchases, feed refused.
- **Requests for winners.** All their claims, repeats, checks and scans take at most 180 requests in one UTC day.
- **Balance.** The fee payer keeps 329,600 + 285,000 + 30,000 for each unfinished purchase or waiting refund after the fee of 5,000. For one claim that is 619,600 lamports. Each other claim whose sent transaction may still charge its fee adds 5,000.
- **One at a time.** The transaction of the previous claim has ended, or could not be read.

**No claim is sent in the first hours of a UTC day.** The first condition holds back requests for the rest of the day, so claims move to its later part. With `r` requests used and `u` unfinished purchases or waiting refunds, the first one can go 24 × (2,605 + `r` + 200 × `u`) ÷ 9,847 hours after midnight UTC:

| Used so far, nothing unfinished                  | First claim at the earliest |
| ------------------------------------------------ | --------------------------- |
| 0                                                | 6:21 UTC, 15:21 JST         |
| 1,000                                            | 8:48 UTC, 17:48 JST         |
| 2,000                                            | 11:14 UTC, 20:14 JST        |
| 48 purchases evenly spread, in the 24-hour model | 20:04 UTC, 5:04 JST         |

Only when there is room does a claim follow its purchase within 8 to 15 seconds, against the target of 60. The 9 seconds measured in [settlement.harness.ts](../settler/settlement.harness.ts) used `RPC_DAILY_REQUESTS=13000`, so that there is room at every hour. The running worker has 10,000.

| Winner's claim                          | Requests                                                                                                                                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Right after its settlement              | 5: genesis hash, blockhash, balance, send, and the ticket 15 seconds later. Counted in [settlement.harness.ts](../settler/settlement.harness.ts). The genesis hash is read once for each process. |
| Saved by an earlier process or version  | 6, because the ticket is read first. Calculated, like the rows below.                                                                                                                             |
| Not final after 15 seconds              | 3 more for each check, and 2 to send it again                                                                                                                                                     |
| Scan for wins that no saved state knows | 1 a day                                                                                                                                                                                           |

With nine unpaid wins at the start, the 24-hour model gives:

| Day                                                  | Purchases accepted, without and with claims | Requests, without and with claims | Wins paid | Requests for winners |
| ---------------------------------------------------- | ------------------------------------------- | --------------------------------- | --------- | -------------------- |
| ten, 48 purchases, evenly spread                     | 48, 48                                      | 6695, 6886                        | 41        | 174                  |
| bursts, 48 purchases in the last hour of the UTC day | 48, 48                                      | 7003, 7166                        | 41        | 174                  |
| pauses, 48 purchases, feed refused                   | 35, 35                                      | 9847, 9847                        | 0         | 0                    |
| a quiet day after the previous one                   | -                                           | -                                 | 29        | 174                  |

On a full day nothing is paid, and the wins wait. They are paid in the order of their purchases once a day has room. Without room, or when the RPC fails, the worker looks again after five minutes. A win that cannot be read waits by itself for five minutes, then twice as long each time, up to 90 minutes. The wins whose last read did not fail go first, so each one that cannot be read holds them back by five minutes at first, and 18 of them by 90. With too little balance, or when the RPC refuses the scan, it looks again after an hour. A claim that fails is logged as `failed` and tried again after 10 seconds, then after twice the time, up to six hours. It never stops the pool. When the oldest win has waited for more than 48 hours, `winner-claims-overdue` with `count` and `oldestAt` appears once a UTC day. Anyone can send `ClaimPayment` by hand meanwhile.

**A refund that the buyer's account refuses.** An empty account cannot receive a principal below the rent-exempt minimum. If a claim fails with `InsufficientFundsForRent` and the error names the buyer's account, the worker logs `refund-claim-deferred` and tries again every 90 minutes. It counts no failure and adds no `limit` stop. The `refunded` stop of the refund itself stays as before. `RESUME_STOP` ends it, and the refund keeps waiting without another stop. If the error names another account or none, it counts as a failure as before. The limit of 180 requests does not apply to refunds. While the RPC fails, the same waits of five to 90 minutes apply, so two hours without the RPC cost at most 55 requests for each refund.

#### Returned deposits

Each purchase leaves two accounts, the ticket and the proof record. `close_ecvrf_ticket` closes both and sends their rent to the buyer on the ticket. The worker does this for fixed-pool SOL purchases while `CLOSE_TICKETS` allows it, in this order:

1. When a draw is final, the worker saves its proof. The proof holds everything that [`verifyEcvrfProof`](../client/gacha.mts) needs without the two accounts.
2. It writes the proof to the bucket `luster-ecvrf-proofs`, under `ecvrf-proofs/<genesis hash>/<program>/<ticket>/<purchase signature>.json`.
3. It reads `PROOF_PUBLIC_URL` + that key without credentials, as a buyer does. Only status 200 with `application/json` and the same bytes counts. The page of a site without this route has status 200 too, and does not count.
4. Only then does it close the ticket, and claims it in the same transaction if nobody has. Up to seven tickets share one transaction.

The program closes a ticket more than 256 slots after its deadline and after the expiry in its ID. Tickets from before the program update of LUS-162 have a random ID, which is no time. The worker then waits for the slots only.

**Requests of the day.** Returns have 400 requests a UTC day of their own, on top of the 10,000 of `RPC_DAILY_REQUESTS`. While `CLOSE_TICKETS` is `off`, their share is 0 and the total stays 10,000. Neither side can use the requests of the other. A return only makes the worker read the balance again before and after its send, for the next `status` or reservation. Those reads, at most two for each return, count among the 10,000: up to 96 a day with 48 returns. After the 400, `return-limit` appears once, purchases, settlements and refunds continue as before, and the returns go on after midnight UTC with the oldest ticket. The value is `RETURN_REQUESTS_PER_DAY` in [settler/guard.ts](../settler/guard.ts).

| Return                                                   | Requests                                                                                        |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| A win, alone in its transaction                          | 6: both accounts with the clock, balance, genesis hash, blockhash, send, and the accounts again |
| A win that was claimed before, or a refund               | 6                                                                                               |
| Up to seven tickets in one transaction                   | 6 in total                                                                                      |
| Closed by somebody else                                  | 1                                                                                               |
| The transaction was lost once                            | 11                                                                                              |
| A draw without a saved proof, whose signatures are saved | 3 more                                                                                          |
| A draw without a saved proof or signature                | 5 more, and up to 20 for each day of the search                                                 |
| Scan for claimed tickets that no saved state knows       | 1 a day                                                                                         |

[returns.test.ts](../settler/returns.test.ts) counts them against a chain without the real program. `bash scripts/measure-returns.sh` counts the first, second and fourth row, and a refund, with the real program on a local validator. The 24-hour model in [reservation-budget.test.ts](../settler/reservation-budget.test.ts) accepts the same purchases with and without returns. With 48 purchases and 11 old tickets, the returns use 340 requests on an evenly spread day and 293 when the purchases come within an hour.

At 30 credits for each request, 10,400 requests a day are 9.4 million of the 10 million credits in 30 days, by calculation. That includes the balance reads above. Web shares the rest.

**Balance.** The fee of a return is paid only if [the required balance](#what-reservations-hold-back) for the present reservations and unfinished tickets remains, with the fees of sent claims. It is compared again right before the send. With too little, the worker looks again after an hour. A return that also claims costs 5,000 lamports, as much as the claim that it replaces. The return of a refund costs 5,000 more.

**Who claims.** While a ticket is covered by the returns, its claim and close share one transaction, and [the winners' claims](#winner-proceeds) leave it alone. They keep every other win: all of them with `off`, and those outside the list with `allowlist`. The two never run at the same time. A refund is still claimed at once and closed later. A refund that [the buyer's account refuses](#winner-proceeds) is paid together with the deposit.

**Failures.** None of them stops the pool.

| What happens                                                        | What the worker does                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The proof is not stored, not readable or different                  | `proof-unavailable` with the `reason` `store`, `read` or `different`. It tries again after 15 seconds, and later after up to five minutes. Nothing is closed, and the proceeds of a win go out by themselves. After ten minutes, `proofs-overdue` with `count`, `oldestAt` and the oldest `ticket` appears once. A restart does not start the ten minutes again. |
| The record in `ecvrf-checks/` is not published, or not even written | `check-unavailable` with the reason. The return waits for the record. After ten minutes, `proofs-overdue` appears in the same way, and the proceeds of a win go out by themselves.                                                                                                                                                                               |
| A shared transaction fails                                          | `return-split`. Each ticket is then sent by itself.                                                                                                                                                                                                                                                                                                              |
| A return fails                                                      | `return-failed` with the ticket and the reason. It is repeated after one minute, then after twice the time, up to six hours.                                                                                                                                                                                                                                     |
| A return that also claims fails twice                               | `return-claims-alone`. Lost transactions do not count here. The winners' claims take over the claim, and the return follows as a close.                                                                                                                                                                                                                          |
| The transaction is lost                                             | It expires, and another one follows after one minute, then after twice the time, up to six hours, but not later than the next midnight UTC. A new day thus starts with the oldest tickets.                                                                                                                                                                       |
| `CloseNotReady`                                                     | The look at the chain was early. It is no failure, and the return is repeated after 15 seconds. From the third time in a row on, it waits like a lost transaction, so that one ticket cannot use up the requests of the day.                                                                                                                                     |
| Somebody else claims or closes first                                | The accounts show it. The return ends or becomes a close. `returned` appears for every closed ticket. Its `sent` is the transaction that the worker sent, or null. If somebody else was faster by a moment, the ticket was closed by their transaction and not by `sent`. Look at the ticket in the explorer to know.                                            |
| The history of a draw is gone                                       | After four reads, `history-unavailable` with the ticket. No proof can be made, so the worker never closes this ticket. If it is closed already, its work ends.                                                                                                                                                                                                   |
| The history of a draw is too long                                   | Others can add transactions to a ticket. After 20 requests the search pauses until the next UTC day and continues behind what it has read. From the second day on, `history-search-paused` with `days` appears. This never counts as a missing history.                                                                                                          |
| A ticket could be closed for more than a day                        | `returns-overdue` with `count`, `oldestAt` and the oldest `ticket`, once a UTC day.                                                                                                                                                                                                                                                                              |

**By hand.** Anyone can claim and close, and pays only the fee. The recipients are fixed by the ticket. First check that the public proof of the ticket opens at its address, because the close removes the accounts. Then send one transaction with `claimTicketInstruction(connection, ticket)`, if the ticket is not claimed, and `closeEcvrfTicketInstruction(connection, ticket, buyer)`, both from [client/gacha.mts](../client/gacha.mts). The worker sees the result by itself. For a `different` proof, compare the public file with `readEcvrfProof` first and ask the owner. The lock keeps the file as it is.

#### Unused reservations

Everyone can reserve and never buy. Until LUS-190, one such buyer used up the day in 7.5 hours. Reads of the pool for unused reservations alone now have their own share of the day: 200 at once, and 2,880 more spread evenly over 24 hours. The read after the last reservation counts there too. The worker refuses nobody for this. More wallets or IP addresses cause no more reads, but [the requests that open reservations hold back](#what-reservations-hold-back) grow from 400 to 2,750 with 13 of them. New purchases then stop at 7,250 requests instead of 9,600. The values are `WATCH_READS` and the two gaps in [settler/guard.ts](../settler/guard.ts).

| State                                      | The pool is read                                              | A purchase is found after                                  |
| ------------------------------------------ | ------------------------------------------------------------- | ---------------------------------------------------------- |
| Within the share, which is the usual state | every 3 seconds                                               | at most 3 seconds                                          |
| Share spent, feed connected                | every 30 seconds, and every 3 while the feed names a purchase | about 3 seconds                                            |
| Share spent, no feed                       | every 15 seconds                                              | at most 15 seconds, or about 67 slots until the settlement |
| A purchase is open                         | every 3 seconds, outside the share                            |                                                            |

**The feed** is a WebSocket to the first URL in `SOLANA_RPC_URLS`, with the same key in the same header. It opens only after the share is spent, and a timer closes it five minutes after the last pass that needed it, without waiting for the cron. The feed settles nothing. Every purchase is read again over HTTP first. It has three subscriptions, all of finalized data:

- **The account of the pool.** A purchase counts only when the queue is longer than the number of settled tickets, so a transfer to the account causes no read.
- **The logs of transactions that name the pool.** Only the event `DrawRequested` that the program itself wrote counts, so another program cannot cause a read. Everyone can send transactions that name the pool. After 20 MB of logs in a UTC day, which cost as much as 100 requests, the feed connects again without them.
- **Slots,** which show that the node still follows the chain.

The feed counts as lost when it closes, sends nothing readable, sends no new slot for five seconds, or contradicts what is read over HTTP. A timer notices the silence, so this does not wait for the next pass. The pool is then read once at once, and every 15 seconds until the feed is back. The next attempt follows after 30 seconds, and later after up to ten minutes. One read that finds a purchase before the feed names it is no contradiction. The feed is dropped only if it still has not named the purchase 12 seconds later, or after five reads without a purchase that it named more than 30 seconds before.

When the feed names a purchase, every pass reads the pool until the purchase is found. If only the logs name it, this ends after 30 seconds, when the deadline has passed. The second message about the same purchase starts nothing new.

QuickNode bills a WebSocket by its size, [15 credits for 0.1 MB](https://www.quicknode.com/docs/solana/websocket-billing). A day of slots is about 50 MB or 250 requests, and the worker adds them to its count. Somebody who writes to the account in every slot, and fills the logs, adds about 700 more. QuickNode's page does not say whether the same price applies to Devnet.

**Cloudflare.** A Durable Object [cannot hibernate](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) while it holds an outgoing WebSocket, so the time counts as duration. A whole day is 128 MB × 86,400 seconds = 10,800 GB-s. [Cloudflare's prices](https://developers.cloudflare.com/durable-objects/platform/pricing/):

| Plan                                  | Included duration                               | A feed that stays open all the time |
| ------------------------------------- | ----------------------------------------------- | ----------------------------------- |
| Workers Free                          | 13,000 GB-s a day                               | 10,800 a day, or 83%                |
| Workers Paid, which this account uses | 400,000 GB-s a month, then $12.50 for a million | 324,000 in 30 days, or 81%          |

All Durable Objects of the account share this amount. The feed is open only on days with many unused reservations, and only after the share is spent.

[reservation-budget.test.ts](../settler/reservation-budget.test.ts) runs 24 hours on a model clock, with 250 ms per slot and the limit of 10,000. `SHOW_BUDGET=1 bun test settler/reservation-budget.test.ts` prints the table.

| Case                                                 | Requests | New purchases stop | Buyers refused | Most slots |
| ---------------------------------------------------- | -------- | ------------------ | -------------- | ---------- |
| one                                                  | 4206     | no                 | 0              | -          |
| one, 48 purchases                                    | 6650     | no                 | 0              | 19         |
| ten                                                  | 4206     | no                 | 0              | -          |
| ten, 48 purchases                                    | 6695     | no                 | 0              | 19         |
| ten, 72 purchases                                    | 7622     | after 21.2 hours   | 6              | 19         |
| pauses, 48 purchases                                 | 6964     | no                 | 0              | 19         |
| bursts, 48 purchases                                 | 6964     | no                 | 0              | 19         |
| bursts every 124 seconds, 48 purchases               | 6631     | no                 | 0              | 19         |
| bursts every 600 seconds, 48 purchases               | 6654     | no                 | 0              | 22         |
| one, 48 purchases, from 6:00                         | 5753     | no                 | 0              | 19         |
| one, 48 purchases, from 18:00                        | 5041     | no                 | 0              | 19         |
| 48 purchases                                         | 5325     | no                 | 0              | 19         |
| one, 48 purchases, transfers                         | 7370     | no                 | 0              | 19         |
| ten, 48 purchases, transfers                         | 7360     | after 22.7 hours   | 1              | 19         |
| bursts, 48 purchases, transfers                      | 7523     | after 22.2 hours   | 3              | 19         |
| 48 purchases, HTTP is 15 seconds behind              | 272      | after 0.2 hours    | 47             | 74         |
| one, 48 purchases, feed late                         | 6828     | no                 | 0              | 47         |
| one, feed refused                                    | 6978     | no                 | 0              | -          |
| ten, 48 purchases, logs 1 slot later                 | 6695     | no                 | 0              | 19         |
| ten, 48 purchases, logs 1 second later               | 6695     | no                 | 0              | 19         |
| ten, 48 purchases, account 1 slot later              | 6684     | no                 | 0              | 14         |
| ten, 48 purchases, account 1 second later            | 6689     | no                 | 0              | 14         |
| bursts, 48 purchases, logs 1 slot later              | 6964     | no                 | 0              | 19         |
| bursts, 48 purchases, logs 1 second later            | 6964     | no                 | 0              | 19         |
| bursts, 48 purchases, account 1 slot later           | 6944     | no                 | 0              | 14         |
| bursts, 48 purchases, account 1 second later         | 6946     | no                 | 0              | 14         |
| ten, 48 purchases, feed late, logs 1 second later    | 6760     | no                 | 0              | 47         |
| ten, 48 purchases, feed late, account 1 second later | 6902     | no                 | 0              | 47         |
| one, 48 purchases, feed refused                      | 9411     | after 23.2 hours   | 0              | 65         |
| one, 48 purchases, feed drops                        | 9630     | after 23.2 hours   | 1              | 62         |
| one, 48 purchases, feed stalls                       | 9582     | after 23.2 hours   | 1              | 66         |
| ten, 48 purchases, feed refused                      | 8860     | after 18.2 hours   | 11             | 65         |
| pauses, 48 purchases, feed refused                   | 9847     | after 16.7 hours   | 13             | 62         |
| one, 48 purchases, feed silent                       | 599      | after 0.7 hours    | 46             | 75         |

"One" reserves every 100 seconds and never buys. "Ten" stands for ten wallets behind three IP addresses, which is one reservation every four seconds with web's limits. "Pauses" is one reservation every 135 seconds, so that every reservation has ended in between. "Bursts" are 13 reservations at once every 135 seconds, from three wallets behind three IP addresses. Every 600 seconds they are 15, and the worker forgets its memory in between. The purchases are those of other buyers. In "transfers", somebody writes to the account of the pool in every slot and names the pool in 20 KB of logs a second. In "later", one of the two messages about each purchase arrives after the other. In "HTTP is 15 seconds behind", the first settlement took 74 slots and stopped the pool.

The same test buys once at 15 different times after the last read, with the share spent, and something about this purchase is lost:

| Lost                                                      | Settled | Refunded | Most slots |
| --------------------------------------------------------- | ------- | -------- | ---------- |
| nothing                                                   | 15      | 0        | 19         |
| the message of the account                                | 15      | 0        | 19         |
| the message of the logs                                   | 15      | 0        | 19         |
| the connection closes                                     | 15      | 0        | 9          |
| the connection stalls                                     | 15      | 0        | 16         |
| the connection begins                                     | 15      | 0        | 19         |
| HTTP is 10 seconds behind                                 | 15      | 0        | 55         |
| the message of the account, and HTTP is 10 seconds behind | 15      | 0        | 55         |
| HTTP is 15 seconds behind                                 | 15      | 0        | 67         |
| the message of the account, and HTTP is 15 seconds behind | 15      | 0        | 67         |
| both messages                                             | 11      | 4        | 93         |
| HTTP is 20 seconds behind                                 | 15      | 0        | 91         |
| the message of the account, and HTTP is 20 seconds behind | 15      | 0        | 91         |

"The connection begins" means that the next connection starts shortly before, during or after the purchase.

**What remains:**

- **More than about 55 purchases a day together with many unused reservations.** With 72 purchases, new ones stop after 21.2 hours, until midnight UTC.
- **A feed that fails all day.** With 48 purchases, new ones stop after 23.2 hours with one buyer who never buys, and after 18.2 hours with ten. If the reservations have pauses as well, it is 16.7 hours, because each restart of the worker reads the chain again. Purchases still settle, after up to 66 slots.
- **Transfers and logs from others in every slot** together with 48 purchases: new ones stop after 22.7 hours with ten wallets, and after 22.2 hours with 13 reservations at once every 135 seconds.
- **Logs that arrive long after the account.** Up to two seconds between the two messages change nothing. If the logs of every purchase came five seconds later, after its settlement, they would count as another purchase. With 48 purchases, new ones would then stop after 23.2 hours with 13 reservations at once. The real difference has not been measured.
- **A purchase that both the account and the logs leave out,** while the feed stays connected. After 20 MB of logs in a day, only the account is left, so losing its one message is enough. The deadline is 96 slots, or 24 seconds, and the pool is read every 30. In the test, 11 of 15 settled, after up to 93 slots, and 4 were refunded. A refund, and a settlement after 73 slots or more, stops the pool until [an operator resumes it](#automatic-stop-and-resume). This needs a spent share, so it cannot happen in the usual state. Reading every 15 seconds would settle all 15, after up to 65 slots. But it takes 2,880 reads more a day, so with ten wallets and 48 purchases, new ones would stop after 17.7 hours instead of not at all. Until the purchase is found, the pool still answers `reserved`. The program refuses a purchase made with that quote, with `DrawInProgress`, while the first draw is open.
- **A node that answers over HTTP far behind the feed.** At 15 seconds, a settlement can take more than 72 slots, which stops the pool, even within the share and without any unused reservation. With the feed, it took up to 67 slots. At 20 seconds, all 15 purchases settled, but after up to 91 slots. Further behind, they are refunded, because the deadline is 24 seconds after the purchase.
- Anyone who uses all 30 reservations of a minute keeps others from getting a quote. This limit does not depend on the requests.
- **Not confirmed:** the connection from the deployed worker. On 2026-12-23 at 19:26 JST, QuickNode accepted the key in the header and all three subscriptions, but from [a script](#check-the-feed) and not from Cloudflare. [Its documentation](https://www.quicknode.com/docs/solana/endpoint-security) recommends the header over the URL, and does not say whether a WebSocket accepts it. If it fails, the log shows `feed-lost` with `transport`, and the rows without a feed apply. Do not put the key into the URL instead, because Cloudflare records it.

The RPC account is a QuickNode trial with 10 million credits a month and 30 credits for each Solana request. That is about 11,000 requests a day, shared with web. When they run out, web's stock display stops too.

**Which limit was reached.** Search the worker's log for `code`:

| Log line                                                                                 | Meaning                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request-limit` with `requests` and `limit`                                              | The worker's own daily limit. `status` answers `stopped`, `limit`, and the state file shows `requestLimitSince`. Requests still succeed. `request-limit-ended` follows after midnight UTC.                                                                                                                                                     |
| `queue-unavailable` and `admission-unavailable` with a `reason`, without `request-limit` | The RPC refuses or fails. `status` answers `unavailable`.                                                                                                                                                                                                                                                                                      |
| `reservation-limit`                                                                      | 30 new reservations in one minute.                                                                                                                                                                                                                                                                                                             |
| `watch-saving` with `reads`                                                              | [The share for unused reservations](#unused-reservations) is spent. It appears once a day. New purchases continue. Every day with this line has had at least 10 minutes of reservations.                                                                                                                                                       |
| `return-limit` with `requests` and `limit`                                               | [The requests for returns](#returned-deposits) are used up. It appears once a day. Purchases and refunds continue.                                                                                                                                                                                                                             |
| `feed-open`                                                                              | The feed watches the pool.                                                                                                                                                                                                                                                                                                                     |
| `feed-lost` with a `reason`                                                              | The feed ended, and the pool is read every 15 seconds. `closed` and `silent` are normal now and then. `logs` means that others caused 20 MB of logs, and the feed continues without them. `rateLimit` and `transport` mean that the RPC refused the connection, `format` that its answer was unreadable, and `contradicted` that it was wrong. |

The `reason` is `rateLimit` for a 429, and `transport` for a 403, a timeout or another failure. A 429 can also appear as `transport`. QuickNode documents 429 for its limits per second. **Its answer after the credits run out is not confirmed.** If the second line continues for more than a few minutes, check the credits in the QuickNode dashboard.

## First deployment

Run every command from the repository root with a Wrangler login for the right account. `W` stands for `bunx wrangler --config settler/wrangler.jsonc`. If the login has more than one Cloudflare account, set `CLOUDFLARE_ACCOUNT_ID` first.

**Every deployment needs `--no-experimental-provision`.** Without it, Wrangler creates a bucket of [settler/wrangler.jsonc](../settler/wrangler.jsonc) that does not exist, and that one has no lock. With it, the deployment fails instead. The option is hidden in the help of Wrangler 4.172.1. Before every deployment, `bunx wrangler r2 bucket list` shows `luster-ecvrf-checks` and `luster-ecvrf-proofs`, and `bunx wrangler r2 bucket lock list <bucket>` shows the prefix `ecvrf-checks/` or `ecvrf-proofs/` without an end. If one is missing, do not deploy.

`D` stands for `W deploy --no-experimental-provision --durable-objects-code-update-mode immediate`. Use it to stop, to resume, for the drill and to replace the running version. After a `W deploy --no-experimental-provision` without the second option, a running Durable Object can keep its old code and settings [for up to 300 seconds](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) and accept reservations meanwhile. With `D`, the new version answered 7.3, about 13, 18.9 and 27.9 seconds after the start of four deployments on 2026-12-23. It can take longer. Until then the old one answers and accepts reservations. Unfinished purchases continue from the storage. Each deployment needs both options again.

| Step                                        | Command                                                                                                                                                                                                                                         | It worked when                                                                                                                                                                                                                                                             |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Create the bucket for the public files   | `bunx wrangler r2 bucket create luster-ecvrf-checks`                                                                                                                                                                                            | `bunx wrangler r2 bucket list` shows it.                                                                                                                                                                                                                                   |
| 2. Lock the records against changes         | `bunx wrangler r2 bucket lock add luster-ecvrf-checks records ecvrf-checks/ --retention-indefinite`                                                                                                                                             | `bunx wrangler r2 bucket lock list luster-ecvrf-checks` shows the prefix `ecvrf-checks/`. Leave `settler-state/` unlocked, because the worker replaces that file.                                                                                                          |
| 3. Prove the lock                           | Run `echo 1 \| bunx wrangler r2 object put luster-ecvrf-checks/ecvrf-checks/lock-test --pipe --remote` twice                                                                                                                                    | The first write succeeds and the second one fails. The test file stays, because the lock also prevents its deletion.                                                                                                                                                       |
| The same for the proofs                     | Repeat steps 1 to 3 with `bunx wrangler r2 bucket create luster-ecvrf-proofs`, `bunx wrangler r2 bucket lock add luster-ecvrf-proofs proofs ecvrf-proofs/ --retention-indefinite` and the test key `luster-ecvrf-proofs/ecvrf-proofs/lock-test` | As in steps 1 to 3. The whole prefix is locked. Web serves this bucket, so nothing else may be stored in it.                                                                                                                                                               |
| 4. Deploy without secrets                   | `W deploy --no-experimental-provision`                                                                                                                                                                                                          | The output lists the cron trigger and no URL. The log then shows `invalid-setting`.                                                                                                                                                                                        |
| 5. Generate and store both keys             | `bun scripts/settler-secrets.ts ECVRF_PROVER_SEED SETTLER_FEE_PAYER_KEY`                                                                                                                                                                        | It prints one line per secret with its name and public key. Keep both lines. It checks the Devnet genesis hash first and changes nothing if a secret already exists.                                                                                                       |
| 6. Test the log redaction                   | `W secret put SOLANA_RPC_URLS`, and enter a URL of the chosen provider with a made-up key                                                                                                                                                       | The made-up key appears neither in the logs nor in the traces of the Cloudflare dashboard after the next cron run.                                                                                                                                                         |
| 7. Store the real RPC URL                   | Run `W secret delete SOLANA_RPC_URLS`. Then run `bun <path to this repository>/scripts/settler-secrets.ts SOLANA_RPC_URLS` in the web checkout whose settings contain `RPC_URL` and `QUICKNODE_API_KEY`.                                        | It prints `Devnet genesis hash: yes` and `SOLANA_RPC_URLS stored`. It shows neither value, and changes nothing if the secret exists or the answer is `no`.                                                                                                                 |
| 8. Prove the stored seed                    | Set `PROVER_CHECK` to a new number and run `W deploy --no-experimental-provision`. Then pass the three values of the log line `prover-check` to `bun scripts/verify-prover-check.ts <public key> <number> <proof>`.                             | It prints the public key of step 5.                                                                                                                                                                                                                                        |
| 9. Write the values to register             | Set `ECVRF_DEPLOYMENT_ID` and `ECVRF_PUBLIC_KEY`, and commit them                                                                                                                                                                               | The enrollment script compares both with this file.                                                                                                                                                                                                                        |
| 10. Register them with the pool             | `bun scripts/enroll-ecvrf.ts <deployment ID> <public key> <number> <proof>`, as in [the deployment guide](LUS-97-devnet-deployment.md)                                                                                                          | The transaction is final. **It cannot be repeated or undone.**                                                                                                                                                                                                             |
| 11. Fill in the rest and fund the fee payer | Set `SETTLER_FEE_PAYER_ADDRESS` and the remaining variables, send the approved amount to that address, and run `W deploy --no-experimental-provision`                                                                                           | `invalid-setting` no longer appears, and `status` answers `open`.                                                                                                                                                                                                          |
| 12. Check the reads of the RPC              | Run `bun <path to this repository>/scripts/verify-rpc-history.ts` in the web checkout of step 7. It tries every RPC method that the worker reads with, and finds the transaction that created the pool in the history.                          | It prints `yes` for all 13 methods. Run it before step 10 and again before step 13, and stop at a `no`. Then check [the feed](#check-the-feed) in the same way. It never calls `sendTransaction`, so the first test purchase is the first proof that the RPC sends.        |
| 13. Make five test purchases                | Buy one draw at a time. For each, subtract the slot of the purchase from the slot of its settlement. Subtract nothing for the finality wait.                                                                                                    | All five are settled, and each total is at most 48. If one is 49 to 72, do not open reservations to buyers, and decide with the owner first. From 73, or after a refund at the deadline, the worker stops by itself. The local measurement cannot show how Devnet behaves. |
| 14. Measure the CPU time                    | See below                                                                                                                                                                                                                                       | Both values stay well below the limit.                                                                                                                                                                                                                                     |

A cron change reaches every location within 15 minutes, and the cron runs every ten minutes. Wait up to 25 minutes for a log line of step 4, 6 or 8 before you look for a fault.

**CPU time.** The account uses Workers Paid, confirmed on 2026-12-23. `limits.cpu_ms` is 30,000. The proof and its two checks are JavaScript curve arithmetic, and the first purchase also derives up to 100 addresses. `cpuTimeMs` in Workers Logs showed 44 ms for the proof check of step 8 and 158 ms for the settlement of the first test purchase, on 2026-12-23. After another first deployment, read both again and write them here.

## Replace the running version

This version replaces the one of `caef77b`, `dfed09c` or `e60998a` on the same storage. Wins that they settled without a claim are queued at the first start, and their settlements and records are not repeated. Secrets, the registration and the balance stay. Do this before everyone can request a quote, and [check the feed](#check-the-feed) before step 3.

1. Check [settler/wrangler.jsonc](../settler/wrangler.jsonc) in the checkout that you deploy from. A deployment replaces every setting of the running worker with this file.
   - `ECVRF_DEPLOYMENT_ID`, `ECVRF_PUBLIC_KEY` and `SETTLER_FEE_PAYER_ADDRESS` are not empty, and equal the registered values and the address of the fee payer. **With an empty value the worker refuses reservations, and purchases that were already accepted are refunded instead of settled.**
   - No temporary value of the first deployment is left: `MANUAL_STOP` and `PROVER_CHECK` are empty, and `crons` is `*/10 * * * *`.
2. Keep a copy of the state file, with the command in [Lost storage](#automatic-stop-and-resume), and note that `status` answers `open`.
3. Run `D`, which [took up to 27.9 seconds to reach the running worker](#first-deployment). After the next cron run, the log shows no `invalid-setting`, the state file has the same stops as the copy, and `status` answers `open`.
4. Make two test purchases, the second one within 120 seconds of the first, while its reservation still counts. A quote of web lasts 90 seconds, and its reservation 30 seconds longer. Both are settled within 48 slots, as in step 13 above, and their records are published.
5. As the last step, rehearse one refund with a new number in [`REFUND_DRILL`](#refund-drill) and `D`, because the repeats of refunds and claims have changed. The ticket is refunded and claimed once each, and the pool stops with `refunded`. Then empty `REFUND_DRILL`, set `RESUME_STOP` to the number of the incident and run `D`. `status` answers `open`.
6. Check the feed once. Keep one reservation open without buying, with a new quote every 100 seconds. With `h` hours since midnight UTC, `watch-saving` appears after about (200 + 120 × `h`) ÷ 18 minutes, so shortly after midnight UTC it is about 11 minutes. `feed-open` follows within ten seconds. If `feed-lost` with `transport` follows instead, the pool still works, with the limits of [the rows without a feed](#unused-reservations). Then make one purchase. It is settled within 48 slots.
7. Confirm one claim, not before [the time that the requests of the day allow](#winner-proceeds): 6:21 UTC (15:21 JST) at the earliest, 8:48 UTC (17:48 JST) after 1,000 requests, 11:14 UTC (20:14 JST) after 2,000. Until then an unpaid win is no fault. From then on the oldest win is paid first, and its finalized ticket shows `claimed`. If the day has no room, look again on the next one. `winner-claims-overdue` reports a win that has waited for more than 48 hours.

**To go back,** run `D` from the checkout of the version before, with its own `settler/wrangler.jsonc` and the present values. The new version only adds the columns `claim_state`, `claim_at`, `claim_since`, `claim_fee` and `claim_failures` to `jobs`, and entries to `numbers`. It also adds the table `returns`. The older ones ignore all of them. Open purchases, reservations, stops and the count of the day continue. The version before sends no winner's claim, and it tries a waiting refund again as an ordinary claim. When this version returns, it queues the wins that were settled meanwhile. A payment that is final stays final. Draws that finished meanwhile get their proofs, too.

**Never go back to a version without the returns after the first ticket was closed.** It cannot read a closed ticket, and stops accepting purchases. Turn the returns off with `CLOSE_TICKETS` instead.

## Turn on the returns

The order matters: a proof must be public before its ticket is closed, and the program must know `close_ecvrf_ticket`. Each deployment needs the approval of the owner.

**1. `off`, before the program update.**

1. Create and lock `luster-ecvrf-proofs`, as in [the first deployment](#first-deployment), and confirm both buckets and both locks.
2. Deploy web with its route `/ecvrf-proofs/…`. An unknown key must answer 404, and not a page with status 200: `curl -si https://testnet.luster.finance/ecvrf-proofs/unknown.json | head -1`.
3. Count the old tickets whose signatures the worker did not save. In the web checkout whose settings contain `RPC_URL` and `QUICKNODE_API_KEY`, run `bun <path to this repository>/scripts/check-old-proofs.ts <SETTLER_FEE_PAYER_ADDRESS>`. It reads only. Each line names a ticket.
   - `signatures saved: no` means that another sender settled or refunded it, so the worker must search its history. The last line has the sum as `searched`. If the worker once lost its storage, it searches for the tickets from before that time as well, whatever this column says.
   - `proof: over the limit` means that the search needs more than one day, and `proof: no` that the RPC did not return the history. Run it again after a `no`, because a failed request looks the same. Do not continue with a lasting `no` before the owner has decided.
4. Set `PROOF_PUBLIC_URL` to `https://testnet.luster.finance/`, leave `CLOSE_TICKETS` at `off` and run `D`.
5. **First check that the worker reaches web.** Both are in the same Cloudflare zone, and this was never tried in a deployment. Make one purchase. Within ten minutes, the log must show no `proof-unavailable` with its ticket, and `curl` must return its proof. If `curl` returns the file and the log shows the `reason` `read`, the worker cannot reach web. Empty `PROOF_PUBLIC_URL`, run `D` and stop here.
6. The old draws get their proofs one after another, from the requests that [the winners' claims](#winner-proceeds) may use, so late in the UTC day. Continue when each ticket of step 3 has its public proof.

The total of the day stays 10,000 requests, and nothing is closed.

**2. `allowlist`, after the program update.** Do this in the same release as the update.

1. Set `CLOSE_TICKETS` to `allowlist` and `CLOSE_TICKET_PURCHASES` to the signatures of the test purchases, and run `D`. The log shows no `invalid-setting`. From now on, up to 10,400 requests a day are possible.
2. For each named purchase, the log shows `returned` with the ticket and, as `sent`, the transaction. Compare that transaction in the explorer: both accounts are closed, and the buyer received the lamports of both.
3. Check that the proof of each closed ticket still opens, and that every other ticket is still open.

**3. `all`.**

1. Run `check-old-proofs.ts` again as in stage 1, and open the public proof of each ticket that it names. **Continue only when every existing ticket has its public proof and no win waits for its claim:** each finalized win shows `claimed`. The day may leave no room for all claims, so look again on the next one. A win without its proof would be claimed by itself first, and its return would cost a second fee.
2. Set `CLOSE_TICKETS` to `all`, empty `CLOSE_TICKET_PURCHASES` and run `D`. The oldest tickets go first, up to seven in one transaction. After a day, the log shows no `returns-overdue`.

**To stop the returns,** set `CLOSE_TICKETS` to `off` and run `D`. A transaction that was already sent can still land. The worker follows it to its end with a few requests of the returns' own share, so on that day the total can be slightly above 10,000. It sends nothing again, and the winners' claims take over the wins. A version that starts with `off` and nothing sent uses none of that share. A closed ticket stays closed.

#### Check the feed

Do this before a deployment that uses the feed for the first time, and after every change of the RPC. In the web checkout of [step 7](#first-deployment), run `bun <path to this repository>/scripts/verify-rpc-feed.ts`. It takes about 30 seconds, reads only, and prints `yes` or `no` and the number of messages, never the URL or the key. All nine lines must say `yes`.

It uses the URL, the header and the subscriptions of the worker. Because the pool can be quiet for hours, it also subscribes to the clock account and to the logs of the token program. Bun opens this connection, and the worker opens its own with `fetch`, so step 6 above is still needed.

## Automatic stop and resume

A stop refuses new reservations and survives restarts. Purchases that were already accepted continue to their settlement, or to their refund and claim. A settlement after 49 to 72 slots only logs `slow-settlement`.

**To stop reservations now:**

1. Stop the quotes of web first, as in [web's guide](https://github.com/luster-finance/web/blob/40123c1fa9b8d04da57bd2c09fcb2770d2e5d2a9/docs/DEPLOYMENT.md#見積もりを急いで止める). It switches all traffic to a version without quotes that was uploaded in advance, which took 8.9 seconds in one measurement on 2026-12-23. If that version is missing, do not build one, and continue with step 2 at once. Open quotes stay valid for up to 90 seconds. Do not wait for them.
2. Set `MANUAL_STOP` to `1` and run `D`, which is `bunx wrangler --config settler/wrangler.jsonc deploy --no-experimental-provision --durable-objects-code-update-mode immediate`. The old version accepts reservations until [the new one answers](#first-deployment), which took up to 27.9 seconds. Without the last option, this can take up to 300 seconds.
3. Do not consider the pool stopped until `status` answers `stopped`. Read it with `curl https://testnet.luster.finance/api/gacha/status`. If the pool was already stopped for another reason, this answer does not show that the manual stop arrived. Look for `manual-stop` in the log or for `manualStopSince` in the state file instead.

During a manual stop, deploy only from a file in which `MANUAL_STOP` is `1`. It is empty in `main`, so a deployment from there opens reservations again.

**To end the manual stop:** first empty `MANUAL_STOP` and run `D`. When `status` answers `open`, return web to its version with quotes, as in the same guide.

Each incident has a number, a reason, a time and a ticket. All four appear in the log line `stopped` and in the state file.

**To resume after an automatic stop, such as `refunded`:** the operator who deploys this worker goes through these steps in this order. Nothing here moves money or a prize.

1. **State file.** Run `bunx wrangler r2 object get luster-ecvrf-checks/settler-state/<genesis hash>/<program>/<pool>.json --remote --file settler-state.json`. `stops` lists every open incident with its `number`, `reason` and `ticket`. Note the highest number. If `manualStopSince` or `requestLimitSince` has a value, that stop continues after this procedure.
2. **Log.** In Workers Logs, find the line `stopped` with the same number, and read the lines of the 15 minutes before it. They name the cause:

   | Log before the refund                                                | Cause                                                                     | Gone when                                                                                                                                                       |
   | -------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `refund-drill`                                                       | [The drill](#refund-drill).                                               | `REFUND_DRILL` is empty.                                                                                                                                        |
   | `invalid-setting`, or `withheld` with the ticket                     | A missing or wrong setting.                                               | It no longer appears after the corrected deployment.                                                                                                            |
   | `queue-unavailable`, `pass-failed`, or `unavailable` with the ticket | The RPC failed or refused.                                                | The lines have ended, and [step 12](#first-deployment) prints only `yes`.                                                                                       |
   | `feed-lost`, or only `watch-saving` earlier on the same UTC day      | The purchase was found too late behind [the share](#unused-reservations). | You may resume once the log confirms this cause. The pool can stop again on the same day. To avoid that, resume after midnight UTC, when the share starts anew. |
   | None of these                                                        | Not known.                                                                | Do not resume. Compare the record of the ticket in `ecvrf-checks/`, and ask the owner.                                                                          |

3. **Ticket.** Open `https://explorer.solana.com/address/<ticket>?cluster=devnet`. What to wait for depends on the `reason` of step 1:
   - `refunded`: a successful `RefundEcvrf` and a successful `ClaimPayment` after the purchase. The worker repeats them while the pool is stopped.
   - `late`: a successful `SettleEcvrf`. The purchase was delivered, only after 73 slots or more, so no refund follows.
   - `limit`: nothing. A transaction of this ticket failed too often and is no longer sent. A settlement still turns into a refund at its deadline, and the others continue only after the resume. After step 5, come back and check that the ticket is settled, or refunded and claimed.
4. **Cause.** Confirm the last column of the table in step 2. A resume does not remove a cause, and the next refund stops the pool again.
5. **Resume.** Set `RESUME_STOP` to the highest number of step 1 and run `D`. The log shows `resumed` with this number. The cron applies a deployment within ten minutes.
6. **Confirm.** `curl https://testnet.luster.finance/api/gacha/status` answers `open`, and the state file shows `open` with no `stops`.

An older number resumes nothing, so an incident that you have not read cannot be skipped. The number may stay in the configuration, because the next incident gets another one. Resuming a `limit` incident also lets its ticket try again. No key of the program's administrator is involved.

The request limit is not an incident. It appears as `requestLimitSince` in the state file and as `request-limit` in the log, and it needs no resume.

**Lost storage.** If the Durable Object loses its storage, stops and used drill numbers are gone, and reservations open again even while the state file still says `stopped`. Act in this order:

1. Save the last state file before any deployment, because the first change of state replaces it: `bunx wrangler r2 object get luster-ecvrf-checks/settler-state/<genesis hash>/<program>/<pool>.json --remote --file settler-state-before.json`. Open the copy, and check that it names the pool.
2. Set `MANUAL_STOP` to `1`, empty `REFUND_DRILL` and run `D`.
3. Compare the copy with the chain before you end the manual stop.

The worker finds pending purchases, unclaimed refunds and unclaimed fixed-pool SOL wins on chain. It does not look for settled draws without a record. A win that it finds this way is only paid, and gets no new record. While only a record is missing, the second RPC is read once a minute, so an unreadable one can stay unread in the 512 slots.

`MANUAL_STOP` set to `1` stops reservations until it is empty again. An automatic stop stays in place either way.

## Refund drill

`REFUND_DRILL` is `<number>:<buyer>`. The worker withholds the settlement of the first purchase that this buyer makes after the setting is deployed. Deploy it with `D` and wait until [the new version answers](#first-deployment), or the purchase can still meet the old setting. The refund, the claim and the automatic stop then work as usual.

The drill exists to rehearse what a buyer sees when a settlement does not arrive, which cannot be caused reliably from outside. It also shows that the operator can withhold a settlement. Use it only for that rehearsal on Devnet. On another public cluster the setting is wrong. The drill is then off and reservations are refused. The log line `refund-drill` and the field `drill` of the public record name the ticket. Each number works once, also after a restart.

## Lost or leaked keys

No copy of the prover seed is kept. The owner decided this, because a copy could compute draws in advance.

Nobody holds a copy of the fee payer key either. The worker cannot show or export it.

| Event                | Effect                                                                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prover seed lost     | Nothing can be settled. Accepted purchases are refunded, and reservations are refused.                                                                    |
| Prover seed leaked   | Its holder can compute a result once the admission slot closes, and with a colluding block producer can choose one. It moves no asset and signs no quote. |
| Fee payer key lost   | The worker sends nothing. Anyone can still refund and claim, because neither needs the buyer or the operator.                                             |
| Fee payer key leaked | Its balance can be stolen, and the operator cannot move it away, at most 829,600 lamports. Prizes and refunds go to the addresses on the ticket.          |
| RPC key leaked       | Someone else uses the quota.                                                                                                                              |

**Replace the prover seed.** The pool registers its public key once, so another seed needs a new program ID, a new pool and a new first deployment. Set `MANUAL_STOP` to `1` and run `D`. After a leak, let the accepted purchases settle first. Then run `W secret delete ECVRF_PROVER_SEED`.

**Replace the fee payer key.**

1. Set `MANUAL_STOP` to `1` and run `D`. The state file shows `manualStopSince`.
2. Wait until no accepted purchase is open. The queue of the pool has no pending ticket, and the last record is published. After a loss, refund and claim them from another wallet instead.
3. Run `W secret delete SETTLER_FEE_PAYER_KEY`. `W secret list` no longer shows it.
4. Run `bun scripts/settler-secrets.ts SETTLER_FEE_PAYER_KEY`. It prints the new address.
5. Set `SETTLER_FEE_PAYER_ADDRESS` to it, fund it and run `W deploy --no-experimental-provision`. `invalid-setting` no longer appears.
6. Empty `MANUAL_STOP` and run `D`. `status` answers `open`.

**Replace the RPC key.** Create a new one at the provider, run `W secret put SOLANA_RPC_URLS` and revoke the old one.

The settlement of a purchase must happen within 96 slots, so a purchase that is open during any of these steps may end as a refund.

## Checks

`bun run test:settler` runs the bundled worker in `workerd` with a stand-in for web and for the RPC. It carries the recorded purchase through a settlement, through a refund drill, through a return and through the feed, and covers the alarm, a restart that keeps the storage, the conditional R2 write and the log lines. `scripts/wrangler-local.sh` keeps Wrangler's files inside `.demo/`. After a change to `settler/wrangler.jsonc`, run `bun run generate:settler-types`.

### Slots from purchase to settlement

Ten conditions were measured on local validators on 2026-12-23. [Conditions and limits](../scripts/settlement-slots.ts)

- **Eight conditions passed.** The largest adjusted value was 19 slots normally, with a limit of 48, and 47 after one or two lost sends, with a limit of 72. The five conditions without a limit ended every purchase with a settlement or a claimed refund.
- **Under load, all 30 purchases settled within the limit.** The fourth and last attempt of `load` was valid: the largest adjusted value was 21 slots, with a limit of 48, at 179.9 ms per slot on average. The first three attempts were not valid, because the validator's slots were too long. None of their 90 purchases exceeded 48 or stayed open. [Fourth run](https://github.com/luster-finance/contracts/actions/runs/51247895995)
- `idle-devnet` is informative.

Local slots are not Devnet's, so the first deployment still checks five test purchases there. Eight purchases on 2026-12-23 took 12 to 19 slots in total.

The measured commits are `e25c183`, `7c849e6`, `0d29553`, and `524026f` for the fourth attempt of `load`. Since then, fixes changed when reservations are refused, how expired or unreadable transactions are followed up, and when lost refunds are searched for. A settlement that is on time takes the same steps, and the pool is still read every three seconds, except after a day with [many unused reservations](#unused-reservations). In the files of `client/` that the settler uses, only the program ID has changed, from `23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf` to `GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6`, and in the program itself. Only the fourth attempt ran with the new ID.

The results are in `docs/settlement-slots/`, `second-run/` and `third-run/` as they were uploaded. An `archive.json` in each names the run, artifacts and SHA-256. The report lists every purchase, the reasons for each later run and the times of all decisions: `bun scripts/measure-settlement.ts report docs/settlement-slots docs/settlement-slots/second-run docs/settlement-slots/third-run <output directory>`. The fourth run is not among these files. Its attempt was the last one, so do not add the label `measure-settlement` again or rerun its job. `just build` and `bash scripts/measure-settlement.sh <condition>` run one condition locally. `load` needs Linux and four cores.
