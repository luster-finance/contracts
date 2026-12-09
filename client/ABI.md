# Demo vault wire format v1

The classic SPL Token mint address identifies one fictional coin. An eligible redemption NFT has zero decimals, supply one, and permanently revoked mint and freeze authorities. Each NFT gets one lifetime issuance. The FT has zero decimals, transfers in whole units, and no freeze authority. The wallet that collects all 1,000,000 FT can redeem.

Use `vaultAddresses(programId, nftMint)` and `vaultInstruction(action, accounts)` from `vault.mjs`. Cluster RPCs, genesis hashes, and planned addresses are in `clusters.json`. A null deployment means there is no verified public receipt yet.

| Position | Account | Lock (byte 0) | Redeem (byte 1) |
| --- | --- | --- | --- |
| 0 | Wallet | signer, writable (pays vault rent) | signer |
| 1 | Redemption NFT mint | read | read |
| 2 | Vault PDA, seeds UTF-8 `vault`, NFT mint bytes | writable | writable |
| 3 | NFT escrow ATA of vault PDA | writable | writable |
| 4 | FT mint bound to this vault | writable | writable |
| 5 | Wallet's NFT account | writable | writable |
| 6 | Wallet's FT account | writable | writable |
| 7 | Classic SPL Token program | read | read |
| 8 | System program | read | omitted |

Instruction data is exactly one byte. To create a fixture, initialize a fresh SPL mint with zero decimals, mint one token to the wallet and revoke its mint authority. Omit its freeze authority at creation. To lock, prepare the vault's NFT ATA, a fresh zero-decimal FT mint with the vault PDA as mint authority and no freeze authority, and the wallet's FT ATA. Use idempotent ATA creation. Lock transfers the NFT, issues 1,000,000 FT and revokes the FT mint authority atomically. On redeem, the wallet supplies a single token account holding the entire original issue and an NFT account owned by that wallet. Burning FT directly with SPL Token destroys the holder's ability to assemble the full issue.

The vault PDA contains 33 bytes: status at offset 0 (1 locked, 2 redeemed), followed by the 32-byte FT mint. Check its program owner before decoding. The state persists after redemption. Explorer links must include the cluster query parameter. No instruction performs a sale, handles physical delivery, or creates a Meteora pool.
