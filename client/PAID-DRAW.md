# Draw payments

The payments program owns quote configuration at `AwHDVNPHkf2mTVbNaMD2yic3iVwxiRcKks16a6WQFBTr`, derived from `paid-config` and program ID `8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2`. Read the signer and treasury from this account before requesting a paid inventory draw. [Payments IDL](idl/payments.json)

## Quote bytes

The server prices the draw from CoinGecko rates and signs exactly these 168 bytes with the quote key. Integers are little-endian.

| Offset | Size | Field |
|---|---|---|
| 0 | 8 | ASCII `LUSQUOTE` |
| 8 | 32 | Inventory program ID |
| 40 | 32 | Buyer wallet. Must be the reservation signer |
| 72 | 32 | Payment mint. `So11111111111111111111111111111111111111112` means native SOL paid in lamports |
| 104 | 8 | `amount` u64 in lamports or token base units. Must be non-zero |
| 112 | 32 | Treasury wallet. Must equal the config treasury |
| 144 | 8 | `expires_at` i64 unix seconds. Rejected when the cluster clock is later |
| 152 | 16 | Request ID. Must equal the `request_id` argument |

`encodeQuote` and `decodeQuote` in [`payments.mjs`](payments.mjs) implement this layout.

## Transaction

`requestInstructions` returns an Ed25519 signature check immediately followed by the inventory reservation. The program verifies the message, transfers SOL or SPL tokens, records the receipt and requests randomness atomically. Reusing the request ID fails before another payment can complete. See the [inventory guide](INVENTORY-DRAW.md) and [machine guide](MACHINES.md) for the two reservation types.

## Operator

`initialize_paid(quote_signer, treasury)` creates the configuration once, with the upgrade authority as admin. `update_paid_config` requires the admin signature. The authorized Devnet setup command is `just setup-paid-devnet <quote signer> <treasury>`.
