# Draw payments

The payments program owns quote configuration at `AwHDVNPHkf2mTVbNaMD2yic3iVwxiRcKks16a6WQFBTr`, derived from `paid-config` and program ID `8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2`. Read the signer and treasury from this account before requesting a paid inventory draw. [Payments IDL](idl/payments.json)

## Quote bytes

The server prices the draw from CoinGecko rates and signs exactly these 168 bytes with the quote key. Integers are little-endian.

| Offset | Size | Field |
|---|---|---|
| 0 | 8 | ASCII `LUSQUOTE` |
| 8 | 32 | Gacha program ID |
| 40 | 32 | Buyer wallet. Must sign the purchase |
| 72 | 32 | Payment mint. `So11111111111111111111111111111111111111112` means native SOL paid in lamports |
| 104 | 8 | `amount` u64 in lamports or token base units. Must be non-zero |
| 112 | 32 | Payment destination. For a draw this is the ticket PDA, which holds the payment in escrow |
| 144 | 8 | `expires_at` i64 unix seconds. Rejected when the cluster clock is later |
| 152 | 16 | Request binding. For a draw this is the first 16 bytes of `quoteBinding` |

`encodeQuote` and `decodeQuote` in [`payments.mjs`](payments.mjs) implement this layout. `encodeEcvrfQuote` in [`gacha.mjs`](gacha.mjs) reads the pool and fills in the destination and the binding. [Quote binding fields](../docs/LUS-97-design.md#proof-wire-format-version-1)

## Transaction

`requestEcvrfInstructions` returns an Ed25519 signature check immediately followed by the purchase. The program verifies the message, moves SOL or SPL tokens into the ticket escrow and records the draw input atomically. Reusing the request ID fails before another payment can complete. The configured treasury receives the payment through `claim_payment` after the prize is delivered. A refund returns it to the buyer. See the [inventory guide](INVENTORY-DRAW.md) and [machine guide](MACHINES.md) for the two pool kinds.

## Operator

`initialize_paid(quote_signer, treasury)` creates the configuration once, with the upgrade authority as admin. `update_paid_config` requires the admin signature. The authorized Devnet setup command is `just setup-paid-devnet <quote signer> <treasury>`.
