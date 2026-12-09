# Free Demo V2 coin draw

The LUS-34 program ID is `8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2`. The inventory PDA is `2uE861gibwcccLExb7mqLtuiBfkqQu36bRrvTdj9ep8g`. [The generated IDL](idl/coin_draw.json) and [Web client](coin-nft.mjs) describe the same program. V1 serials and V2 serials refer to separate editions. Enable V2 only after verifying the Devnet executable and inventory. Switching the UI back to V1 leaves both histories available.

For the local split issuer, see [V2 issuance and authority](../docs/TECHNOLOGY.md#v2-issuance-and-authority).

## Verified Devnet draw

[Luster Demo Coin V2 #06](https://explorer.solana.com/address/7VUs66CaeVZn1NDrSjRqgZzVNhSD1mX62zRKxEJzygo9?cluster=devnet) was issued to `CWqHuxG7FNE7DjkTSXjn2LehstxXxiNu3megFB1znzBF` at finalized slot 531130858. The [draw transaction](https://explorer.solana.com/tx/5VYPXcewPVPML5BH6ZKBybeYjcKr7Hb913sNbp5FC6krmckjqTtJwTbwu68wMTkhg3MqSpUt4uX5U9pERvatQMxM?cluster=devnet) invoked Metaplex Core. The [deployment and draw receipt](nft-devnet.json) records the program, inventory, request ID, asset and owner at verification. Replaying that request returned the same asset with 31 of 32 serials remaining.

## Request, reveal and hold

The wallet pays network fees and rent in test SOL. Each accepted draw yields one transferable [Metaplex Core](https://developers.metaplex.com/core/create-asset) asset. The original recipient remains on the receipt after transfer. The asset records its current owner, name and a self-contained JSON metadata URI. The metadata links to the [coin artwork from Twemoji](https://github.com/jdecked/twemoji/blob/50c7abfe6813680455781862f7b34305cd1eb9f5/assets/72x72/1fa99.png), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Its update authority is the inventory PDA. The program provides no metadata update instruction. The flow draws on [Collector Crypt's product guide](https://docs.collectorcrypt.com/product-info) and [Doom's Core mint](https://github.com/doom-protocol/doom-nft-program/tree/67d4e1b3df42f18b0d65d46977ab3dca5499d14d).

Persist 16 random bytes per intended draw and wallet **before** opening the signature prompt. A refresh, timeout, duplicate click or lost confirmation must reuse those bytes. Allocate a new ID only for an explicit additional draw.

```js
import { Transaction } from '@solana/web3.js';
import { drawInstruction, readDraw, readInventory } from './coin-nft.mjs';

// requestId is a Uint8Array restored from persistent storage for this wallet.
// When starting a new draw, generate it with crypto.getRandomValues(new Uint8Array(16)).
let coin = await readDraw(connection, wallet.publicKey, requestId);
if (!coin) {
  const block = await connection.getLatestBlockhash('confirmed');
  const tx = new Transaction({ feePayer: wallet.publicKey, ...block })
    .add(await drawInstruction(connection, wallet.publicKey, requestId));
  const signature = await wallet.sendTransaction(tx, connection);
  await connection.confirmTransaction({ signature, ...block }, 'confirmed');
  coin = await readDraw(connection, wallet.publicKey, requestId);
  if (!coin) throw new Error('Draw has no confirmed receipt');
}
// coin.asset, coin.serial, coin.name, coin.metadata, coin.owner, coin.recipient
```

Use a connection with commitment `confirmed` or `finalized` consistently. `readInventory(connection)` returns `{ total, remaining }` or `null` before initialization. On any send or confirmation error, recover by reading the same request. A competing transaction for that ID may already have committed. A missing receipt after an ambiguous timeout can still appear while the old blockhash is valid. A confirmed `SoldOut` error has Anchor code 6000. After an owner burns an NFT the issued serial stays consumed and the asset is unavailable.

The program chooses from the remaining serials using a hash of the public slot, wallet, request ID and inventory bitmap. Solana serializes writes to that bitmap. Users can simulate and select inputs or timing. This predictable, modulo-biased demo draw has no VRF or commercial fairness guarantee. The draw has no purchase price, buyback, fractional token or redemption.

## Dedicated Devnet operator

1. Configure `DEMO_PAYER`, `DEMO_NFT_PROGRAM_KEY` and `DEMO_NFT_BUFFER` in the ignored local `.env`. Use the dedicated Devnet signing files outside the repository. The program key must match the IDL. Use a separate buffer for the new program.
2. Run `just build-nft` and `just deploy-devnet-nft`. The deploy recipe checks the Devnet genesis hash and program key before signing.
3. Generate and save a 32-digit hex request ID, e.g. with `openssl rand -hex 16`. Run `just draw-devnet-nft <saved-id>`. A fresh deployment initializes the fixed inventory on the first call. The CLI waits for finalization, verifies the Core account and prints the signatures and asset. Repeating the same ID returns the existing receipt.
4. After editing the program interface, regenerate the Web IDL from `target/idl/coin_draw.json` using `anchor build` in the workspace. CI compares the committed copy byte for byte.
