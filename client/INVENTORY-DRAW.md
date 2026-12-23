# Inventory escrow draw

The Gacha program holds 100 distinct fictional coins in one Metaplex Core collection named `Luster Coin Pack`. A wallet buys one draw with a signed quote. The payment waits in the ticket's escrow. The operator proves the result with ECVRF, and one transaction verifies the proof and transfers the selected coin to that wallet. If no proof arrives before the deadline, the buyer gets the payment back. Anybody can pay the fee of the delivery, refund and claim transactions.

| Account | Seeds |
| --- | --- |
| Pool and escrow owner | `["pool"]` |
| Core collection | `["collection"]` |
| Coin | `["coin", serial as u8]`, serials 1 to 100 |
| Ticket | `["ticket", pool, buyer, requestId]` |
| Proof record | `["ecvrf-record", ticket]` |

## Buy and settle

Use [the browser client](gacha.mjs) with [the Anchor IDL](idl/gacha.json). The pool admits one purchase at a time. Read [`ecvrfAdmission`](../indexer/README.md#fixed-ecvrf-admission) from the indexer to see whether it is open.

1. Choose the quote's expiry and build the 16-byte request ID with `encodeTimedRequestId(expiresAt, random)`. Its first eight bytes are the expiry and its last eight are random. Persist the ID before asking the buyer to sign, and the purchase signature before sending. Before retrying, call [`readEcvrfDraw`](../docs/STRUCTURE.md#read-fixed-pool-ecvrf-state-without-the-indexer) with the saved signature. An absent ticket does not show that the purchase never happened, because a finished ticket can be closed. Buying again under a new ID in that case pays twice.
2. The quote service calls `encodeEcvrfQuote(connection, pool, fields)` and signs the 168 bytes. The signer and proceeds wallet come from the [paid configuration](PAID-DRAW.md). The quote fails if another purchase changes the stock first.
3. The buyer submits both instructions from `requestEcvrfInstructions` in order. Payment, queue entry and the snapshot of the remaining coins succeed or fail together. For an SPL payment, the ticket's associated token account (ATA) must exist first. Create it in an earlier transaction or before the Ed25519 instruction in the same one.
4. The prover reads the finalized purchase and the bank hash of its admission slot, and anyone submits the proof with `settleEcvrfInstruction`. It must land before the deadline, 96 slots after admission.
5. From the deadline slot on, anyone can submit `refundEcvrfInstruction`. After delivery or refund, `claimTicketInstruction` pays the proceeds wallet or the buyer. For SPL, the recipient's ATA for the payment mint must already exist.
6. After the claim, anyone can submit `closeEcvrfTicketInstruction`. It closes the ticket and the proof record and returns the rent of both to the buyer. It must land more than 256 slots after the deadline and after the quote has expired. `readEcvrfProof` before the close and `restoreEcvrfProof` after it return the same proof. Both need an RPC that still has the transactions.

The request ID rule and step 6 take effect with the LUS-162 program update, which is not on Devnet yet. Until then the program accepts any 16-byte ID, including the timed form, and the ticket and record stay open. After the update, an ID that does not start with the quote's expiry returns `InvalidRequestId`, and an expiry more than 3,600 seconds ahead returns `QuoteTtlTooLong`.

The [design](../docs/LUS-97-design.md) describes the proof format, the selection rule and what the operator can and cannot influence.

## Inventory verification

For each serial in ascending order, SHA-256 the raw UTF-8 bytes of its published JSON. Starting with 32 zero bytes, compute SHA-256 over the concatenation of ASCII `luster-inventory/inventory`, previous hash, serial byte, 32-byte asset address and metadata hash. Coin 100 seals this hash, and every ticket snapshot commits to it. Metadata uses schema `luster.demo-coin`. The manifest records the asset addresses, names, JSON and image hashes and mint signatures. The JSON and the image bytes can be checked again after mint.

Every asset links to the canonical collection through its Core update authority. Asset creation is available only to the seeding admin, in ascending order, until coin 100.

The operator check requires these metadata values.

| Field | Rule |
| --- | --- |
| Collection `name` and coin `Edition` | `Luster Coin Pack` |
| Coin `Status` | `Fictional demo coin` |
| Coin `name` | Unique, 1 to 64 bytes in UTF-8, and not ending with a number |
| Coin `Serial` | Absent. The serial is part of the asset PDA and the JSON path. |
| Coin URL | `https://testnet.luster.finance/inventory/{serial}.json`, with two digits below 100 |

## Commands

- `bun scripts/gacha-devnet.ts metadata` checks all live JSON documents and image bytes without a wallet. Add a directory to check unpublished files without network access, for example `bun scripts/gacha-devnet.ts metadata ../web/public/inventory`.
- For a separately provisioned deployment, follow the [deployment runbook](../docs/LUS-97-devnet-deployment.md#4-create-the-pool-and-the-coins). `initialize` and `seed` verify the upgrade authority and the approved program bytes before each run, and `seed` checks the committed prefix.
- `just verify-devnet-inventory` reads the finalized collection, inventory, current asset accounts and published media. Use the before-draw snapshot to distinguish initial escrow ownership from later transfers.
- `just check` runs the 100-asset flow on a local validator.

## Recorded ORAO demo

The first public Devnet demo used ORAO, which this version no longer supports. Its accounts stay on Devnet as a past record. [`inventory-first-draw.json`](inventory-first-draw.json) holds its first draw.

| Account | Devnet address |
| --- | --- |
| Gacha program | [23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf](https://explorer.solana.com/address/23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf?cluster=devnet) |
| Pool and escrow owner | [EUr22n9XtnfKPqJoZCQNj4W1fLQ3TEY5QHpWQ3t9svsr](https://explorer.solana.com/address/EUr22n9XtnfKPqJoZCQNj4W1fLQ3TEY5QHpWQ3t9svsr?cluster=devnet) |
| Core collection | [hMA9o44FaF1ZGfzDxFtkRXxnF2CqbLnNemVvKxx42Tr](https://explorer.solana.com/address/hMA9o44FaF1ZGfzDxFtkRXxnF2CqbLnNemVvKxx42Tr?cluster=devnet) |

To verify one of its draws, use the [verifier and manifest that match the deployment](https://github.com/luster-finance/contracts/tree/b8907b97675587d2180729f8c69209019826a218). The [last guide to the ORAO route](https://github.com/luster-finance/contracts/blob/43de8d91f3f8f70b4b4a6d1606e2fbcfa7ffdb25/client/INVENTORY-DRAW.md) explains its request seed, selection rule and trust assumptions.
