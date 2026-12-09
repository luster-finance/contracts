# Free whole-coin draw v1

Each cluster has one fixed inventory of 32 fictional pieces, serials `LUS-DEMO-001` through `LUS-DEMO-032`. A successful draw assigns one whole serial to its signing wallet. No payment, token mint, buyback or physical delivery occurs. Solana charges a network fee in test SOL to the transaction fee payer, who may sponsor the recipient.

1. Use the `devnet` entry in `clusters.json` for the sales demo. A null deployment means there is no verified public receipt. Derive the inventory PDA with `inventoryAddress(programId)` (UTF-8 seed `coin-gacha-v1`).
2. An operator initializes the shared inventory once. Data is byte `10`. Accounts in order are the writable signing payer, writable inventory PDA and System program.
3. Read `decodeInventory(programId, await connection.getAccountInfo(inventoryAddress(programId)))`. Disable draw at zero remaining. Pass its count to `drawInstruction(programId, recipient, count)`. Data is two bytes, `11` and the expected number of completed draws. Accounts in order are the signing recipient, writable inventory PDA and SlotHashes sysvar. The recipient never selects a serial. On a stale count, refresh the UI and let the user decide whether to draw again.
4. Confirm the transaction and find the assignment with `draw === count + 1` and the signing recipient. The transaction's return data is two bytes, the 1-based draw number and 1-based coin number. Append `?cluster=testnet` or `?cluster=devnet` to the Explorer transaction URL.

Inventory layout is version (1 byte), completed draw count (1 byte), then 32 records in serial order. Each record is a 1-byte draw number (zero while available) and the 32-byte recipient. The demo uses the recent on-chain slot hash to select among remaining pieces. The public inputs make the outcome predictable. This mechanism is suitable for fictional, free draws.
