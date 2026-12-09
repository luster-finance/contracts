# Paid Demo V2 coin draw (LUS-35)

`draw_paid` charges a price quoted by the Web server and draws one coin in the same instruction. If any check, the payment or the NFT mint fails, nothing is charged and nothing is issued. Paid coins come from their own 32-serial inventory and are named `Luster Demo Coin V2 Paid #NN`. The free `draw` instruction and its inventory are unchanged.

| | Devnet |
|---|---|
| Program | `8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2` (same program as the free V2 draw) |
| IDL | [`idl/coin_draw.json`](idl/coin_draw.json) |
| Paid config PDA `["paid-config"]` | `AwHDVNPHkf2mTVbNaMD2yic3iVwxiRcKks16a6WQFBTr` |
| Paid inventory PDA `["paid-inventory"]` | `68xS1Um2ZyqXFriMv5YcuiMwhvPA1oXg193fG6BMZ7BK` |
| Quote signer | `7BCqzFYDePXEDMu5rRcAmeqzeLjyzzxvZCfJj96aLe1j` |
| Treasury wallet | `Ac5fjYnZdNAAbj8fKDqbLUZG8yHf35BQaymEu48uJFCY` |
| Treasury Devnet USDC ATA | `J9vaJ91NrjhJZfhym2h2Qwf4BS6uFwbLX1BohT4yXr87` (mint `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`) |

[Deployment and verification receipt](paid-devnet.json): a 0.001 SOL paid draw issued [Paid #09](https://explorer.solana.com/tx/3kmkkZPMchYv373rHfpXv4YRzYjE32bTaBGzHW7ErxYeZuT81TnfCJkDsc2ho7mRn22t4AotV7byLuHj7A6eTSWv?cluster=devnet), and a free draw after the upgrade still issued V2 #13.

## Quote bytes

The server prices the draw from CoinGecko rates and signs exactly these 168 bytes with the quote key. Integers are little-endian.

| Offset | Size | Field |
|---|---|---|
| 0 | 8 | ASCII `LUSQUOT1` |
| 8 | 32 | Program ID |
| 40 | 32 | Buyer wallet. Must be the `draw_paid` signer |
| 72 | 32 | Payment mint. `So11111111111111111111111111111111111111112` means native SOL paid in lamports |
| 104 | 8 | `amount` u64 in lamports or token base units. Must be non-zero |
| 112 | 32 | Treasury wallet. Must equal the config treasury |
| 144 | 8 | `expires_at` i64 unix seconds. Rejected when the cluster clock is later |
| 152 | 16 | Request ID. Must equal the `request_id` argument |

`encodeQuote` and `decodeQuote` in [`coin-nft.mjs`](coin-nft.mjs) implement this layout.

## Transaction

Send `[ComputeBudget (optional), Ed25519 verify, draw_paid(request_id, quote)]`. The Ed25519 instruction must come immediately before `draw_paid` and hold exactly one signature with the public key, signature and message inline (instruction index `0xffff`, the default of `Ed25519Program.createInstructionWithPublicKey`). The signed message must equal the `quote` argument byte for byte. `drawPaidInstructions` returns both instructions. Budget about 400k compute units.

`draw_paid` accounts in order: `buyer` (signer, writable), `config`, `inventory` (writable), `receipt` (writable, `["paid-receipt", buyer, request_id]`), `asset` (writable, `["asset", receipt]`), `treasury` (writable, the config treasury wallet), `payment_mint`, `buyer_token` (writable), `treasury_token` (writable), `token_program`, `instructions` (`Sysvar1nstructions1111111111111111111111111`), `core_program`, `system_program`.

- **SOL**: pass the program ID for the four optional accounts. Lamports go straight to the treasury wallet, which must already be rent-exempt.
- **SPL**: pass the mint, the buyer's token account, the treasury's ATA for that mint and the mint's token program (Token or Token-2022). The program does not create the ATA. It fails with `InsufficientPayment` if the treasury balance grows by less than `amount`, for example because of a Token-2022 transfer fee.

```js
import { Transaction } from '@solana/web3.js';
import { drawPaidInstructions, readPaidDraw } from './coin-nft.mjs';

// quote (168 bytes) and signature (64 bytes) come from the server; requestId is persisted before signing.
let coin = await readPaidDraw(connection, wallet.publicKey, requestId);
if (!coin) {
  const block = await connection.getLatestBlockhash('confirmed');
  const tx = new Transaction({ feePayer: wallet.publicKey, ...block }).add(
    ...await drawPaidInstructions(connection, { quote, signature, quoteSigner, tokenProgram }),
  );
  const sig = await wallet.sendTransaction(tx, connection);
  await connection.confirmTransaction({ signature: sig, ...block }, 'confirmed');
  coin = await readPaidDraw(connection, wallet.publicKey, requestId);
}
// coin.asset, coin.serial, coin.name, coin.paymentMint, coin.amount (bigint), coin.owner
```

Retrying the same request ID never charges twice: the receipt PDA can be created only once, so a second transaction fails before any transfer. Check `readPaidDraw` before asking for a new quote or signature. Reuse the request ID after a timeout; issue a new one only for an explicit additional draw.

A server can sign with Node's built-in Ed25519: `crypto.sign(null, quote, privateKey)`.

## Errors

Anchor codes from the IDL: 6002 `MalformedQuote`, 6003 `MissingQuoteSignature`, 6004 `InvalidQuoteSignature`, 6005 `WrongQuoteSigner`, 6006 `QuoteMismatch`, 6007 `WrongProgram`, 6008 `WrongBuyer`, 6009 `WrongRequest`, 6010 `WrongTreasury`, 6011 `WrongMint`, 6012 `QuoteExpired`, 6013 `InsufficientPayment`. 6000 `SoldOut` applies to the paid inventory as well. An invalid Ed25519 signature fails in the precompile before `draw_paid` runs.

## Operator

`initialize_paid(quote_signer, treasury)` can be called once, only by the program upgrade authority, which becomes the config admin. `update_paid_config(quote_signer, treasury)` rotates either key and needs the admin signature. `just setup-paid-devnet <quote signer> <treasury>` funds the treasury to 0.05 SOL, creates its Devnet USDC ATA and creates or updates the config. `bun scripts/paid-devnet.mjs verify <hex request id> <quote key file>` runs a 0.001 SOL paid draw when the local key is the configured signer.
