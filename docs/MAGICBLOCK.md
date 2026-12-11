# MagicBlock draw protocol

A buyer selects the paid MagicBlock route by signing the instructions from `requestMagicInstructions`. The existing fixed `request` and weighted `request_ticket` entry points continue to create ORAO requests. The two programs’ result accounts have different owners. A MagicBlock ticket references an Inventory-owned `MagicResult` at `["magic-result", receipt]`. The ticket itself uses `["ticket", pool, buyer, requestId]` for both draw types.

## Purchase and authority

The fixed pool’s Payments configuration or the weighted machine supplies the trusted quote signer. The quote service calls `encodeMagicQuote(connection, pool, queue, fields)`, signs its 168 bytes, and passes the quote, signature and queue to the buyer. The signed destination is the ticket PDA. The mint, amount, buyer and quote expiry use the Payments wire format. The first 16 bytes of the following SHA-256 digest occupy the quote request-ID field. The full digest is the oracle caller seed.

```text
"luster/magic-request" || pool || ticket || queue || proceedsWallet ||
sealedRoot || oddsVersion:u64 || timeoutSlots:u64 || poolCurrencyMint ||
decimals:u8 || ticketPrice:u64
```

Integers use little-endian encoding. Weighted draws use a zero root. Fixed draws use zero version, currency key, decimals and ticket price. The fixed deadline is 96 slots from admission. Weighted draws use the machine policy at admission, from 10 to 216,000 slots. At 400 milliseconds per slot this ranges from about 4 seconds to 24 hours (about 38 seconds for fixed inventory). Actual elapsed time follows the cluster slot rate. Both the signed seed and the stored deadline use that slot count. The 120-second wall-clock retention of the official queue is independent: if the queue purges the request earlier, the buyer still waits until the ticket deadline to claim a refund. The quote's timestamp only limits admission. The program captures the inventory bitmap at purchase and the weighted pool’s weights and version. The ticket holds SOL or its own canonical token account. Create the ticket’s associated token account before a token purchase and the recipient’s associated token account before claiming. The buyer must own the paying account. Token mints must have the standard 82-byte layout.

| Instruction | Signer and accounts | Committed effect |
| --- | --- | --- |
| `request_magic` | Buyer signs. The preceding Ed25519 instruction verifies the quote. Only the quote-bound queue owned by the official VRF program is accepted. Inventory signs the CPI as its request identity. | Payment, ticket, result account, one reservation and the official request commit atomically. |
| `record_magic` | The SDK checks the signer PDA derived by the official VRF program for this Inventory program. The queued callback supplies the result address and caller seed. | Before the deadline, store the 32 bytes and acceptance slot once. At or after the deadline acknowledge delivery without writing a result, so the official queue can pay the oracle and remove the request. |
| `settle_magic` | Any payer signs. The ticket names the buyer, fixed pool and result. Inventory checks the current FIFO head, selected asset PDA and collection. | The pool signs the Core transfer. Record the selection bitmap, serial and asset, clear its bit and advance the head. |
| `fulfill_magic_ticket` | Any payer signs. Machine, pending ticket, result, buyer, prize position, Core asset and rent sponsor must match. | The machine signs the Core transfer. Record the win, inventory version and buyback terms through the same settlement function as ORAO. |
| `refund_magic` | Any submitter. The pending ticket and its result must match the supplied pool. | At or after the deadline an unanswered ticket becomes refunded. Remove its fixed reservation or clear the machine’s pending ticket. |
| `claim_payment` | Any submitter. Recipient is the recorded buyer on refund or the recorded proceeds wallet on a win. | Pay the recorded principal once in its original currency. For SPL, drain the ticket ATA to the canonical recipient ATA and return its rent to the buyer. |

A verified result accepted before its deadline remains claimable after the deadline. On-chain writes serialize settlement, refund and claim. Late callbacks leave expired and refunded tickets intact. Fixed MagicBlock admission requires an empty pending queue or the Inventory-owned MagicResult of its last reservation. The SDK reads the tail before building the purchase. If another MagicBlock purchase changes the tail first, rebuild with `requestMagicInstructions` and sign the new transaction. If ORAO occupies the tail, wait for that reservation to settle before rebuilding. Fixed ORAO receipts have no timeout, so an ORAO outage can close fixed MagicBlock admission indefinitely. A rejected purchase takes no principal. Weighted machines use independent queues. An ORAO reservation may still follow a MagicBlock reservation. In fixed inventory the queue stores receipt addresses in purchase order. Removing an expired reservation shifts pending positions while preserving their relative order. The authoritative head is `pool.queue[pool.settled]`. A settled ORAO receipt records its final queue position. No reserved prize bit is cleared on refund.

## Replay and retrieval

Read `readMagicResult(connection, receipt)` and the ticket. For a fixed result, use `selectSerial(output, selectionInventory)` with the bitmap captured immediately before delivery. Earlier FIFO winners can change the bitmap between purchase and settlement. For a weighted result, use `replayMachineDraw(output, ticket, 'magicblock')`. Each tier and position starts with the existing rejection sampler. If all four words are rejected, hash the last digest with the prefix `luster-machine/magic-retry` until a word is accepted. ORAO retains its 64-byte input and finite-sampler refund rule.

Use `nextSettlement` for the fixed head, `fulfillMagicInstruction` for a weighted winner and `refundMagicInstruction` followed by `claimTicketInstruction` on expiry. Refund and claim may be submitted separately. Reload the terminal ticket before using the claim builder. The indexer exposes the provider, replay rule, queue, caller seed, snapshots, output, claim recipient and payment. An older ORAO database row may omit the provider and replay rule. Treat those rows as ORAO.

## Downgrade on localnet

Stop issuing MagicBlock quotes and wait for every outstanding quote to expire. Settle all pending fixed reservations under the current program, including ORAO receipts shifted by a refund. The earlier program requires each receipt’s original sequence to equal the queue head. Complete every MagicBlock prize delivery or timeout refund and run `claim_payment` for each ticket. A fixed ticket marked won or refunded may still hold the full principal.

Run `ANCHOR_PROVIDER_URL=http://127.0.0.1:19899 bun scripts/check-magic-drain.ts` against the local validator before replacing the program. It reads finalized accounts and exits successfully when both the fixed pending queue and the list of pending or unclaimed MagicBlock tickets are empty. The fixed scan includes partially processed mixed queues. The ticket scan includes refunded reservations already removed from those queues.

## Local validator

Install the repository toolchain and Rust 1.98.0 with the protobuf compiler. On Ubuntu install `protobuf-compiler` and `libudev-dev`. Run `just verify` from a checkout containing commit `e5b0fff735932bdb8ac01334d2bc3cddf745b303`. The validator harness builds that Inventory revision and upgrades it while ORAO tickets are pending. A separate ledger covers MagicBlock admission with a prior ORAO reservation and the oracle outage. Set `DEMO_NFT_LOCAL_PORT` to choose a free start port for the range of 61 ports. [Test commands and coverage](CONTRACT-TESTS.md)

The fixture script builds the [official program, CLI and oracle at cacbdd8](https://github.com/magicblock-labs/solana-vrf/tree/cacbdd8213727fbf1747a52bb394a32f5f881e4d). It uses Agave 4.4.2, platform tools v1.57, Anchor 1.2.2 and ephemeral-vrf-sdk 0.20.1. The [LUS-89 localnet measurement](https://github.com/luster-finance/contracts/pull/18#issuecomment-7617625043) records the SDK and scoped callback compatibility. The test registers a fresh local oracle, terminates its process during the outage and restarts it before the official 120-second queue expiry. It reads the proof CPI, result, account deltas and NFT owners at finalized commitment. Every run prints transaction signatures, ticket rent, result rent, network fee, queue fee and actual principal.

Production queue availability, an operator’s recovery time, public fee policy and Web integration require separate verification. A mint authority can freeze a token account. Unsolicited tokens in an escrow ATA accompany its principal to the same recipient. Network and oracle fees and retained proof-account rent are outside the refund. The new route requires the quote signer and Web to adopt the new builders before offering it to buyers.
