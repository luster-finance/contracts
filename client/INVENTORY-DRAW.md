# V3 Devnet escrow draw

The V3 program holds 100 distinct fictional coins in one Metaplex Core collection. A wallet reserves a place in the draw queue, optionally paying a signed CoinGecko quote. ORAO supplies randomness. A second transaction transfers one existing asset from escrow to that wallet. The program charges the ORAO Devnet fee and account rent at request time, including for a free ticket. Anybody can pay the settlement transaction fee.

| Account | Devnet address |
| --- | --- |
| V3 program | [23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf](https://explorer.solana.com/address/23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf?cluster=devnet) |
| Pool and escrow owner | [EUr22n9XtnfKPqJoZCQNj4W1fLQ3TEY5QHpWQ3t9svsr](https://explorer.solana.com/address/EUr22n9XtnfKPqJoZCQNj4W1fLQ3TEY5QHpWQ3t9svsr?cluster=devnet) |
| Core collection | [hMA9o44FaF1ZGfzDxFtkRXxnF2CqbLnNemVvKxx42Tr](https://explorer.solana.com/address/hMA9o44FaF1ZGfzDxFtkRXxnF2CqbLnNemVvKxx42Tr?cluster=devnet) |

## First finalized transfer

The local Web build indexed all 100 escrowed coins before the wallet submitted its free draw. Three of four configured ORAO authorities supplied valid Ed25519 signatures. Independently recombining them and replaying the selection yielded **Korvia Owl #10**, the same asset that Core transferred to the buyer. The Web index then showed 99 in escrow and one claimed. The browser used Wallet Standard. Paid V3 reservations were tested on a local validator, and V2 retained its verified CoinGecko deployment. [Existing mint](https://explorer.solana.com/tx/2CjRbGQVEXjvuBcCvc6xk7tJgAtXU3fXp9tksmHuCGXapwwWboBufmw8EaZBu5H1RCYV5sFyNmHQLRTGhD7cckVv?cluster=devnet) · [Reservation](https://explorer.solana.com/tx/UwfLW3sS9NEJ7HVepFyFoUoPh8BeMeWuUxbCj42BSXieBC7nKMfMmWH4Ja6CnJGLg6f24rqG29A3yUo2qhP2FTg?cluster=devnet) · [Escrow transfer](https://explorer.solana.com/tx/4B8vkiu3g62368eu8fcqjbUrf2jKQqazM1rqkREdPqP6sewQDfwxvT6WCkHwsexGdrhL4VT5tMmyirWFCUCui1wA?cluster=devnet) · [Replay inputs and index snapshots](inventory-first-draw.json) · [100-coin mint manifest](inventory-devnet.json)

## Integration

Use [the browser client](inventory-draw.mjs) with [the Anchor IDL](idl/inventory_draw.json). Persist a random 16-byte request ID before asking the buyer to sign. The receipt PDA is derived from `["request", buyer, requestId]`. Read it before retrying. An absent receipt means the reservation has not been observed. A receipt with serial 0 is pending. A positive serial identifies the coin awarded at settlement, whose present owner may change later.

1. Call `requestInstructions(connection, buyer, requestId, paid?)`. For a paid draw sign the normal 168-byte quote encoded by `encodeInventoryQuote`, which binds the V3 program address. The signer, treasury and payment validation come from the live V2 paid config. SOL and token payments use the V2 settlement checks. The accepted payment, queue entry and fresh ORAO account creation succeed atomically.
2. Submit all returned instructions in order. ORAO fulfills the request asynchronously. Call `nextSettlement(connection, payer)` to get the instruction for the oldest pending receipt. A null response means the queue is empty or its head is waiting for ORAO. A competing settler may finish first. Refresh the queue and the buyer's receipt after a failed or ambiguous confirmation.
3. Read the settled receipt and derive its asset address with `assetAddress(serial)`. Asset PDAs use `["coin", serial as u8]`. Every asset links to the canonical collection through its Core update authority. Each award invokes Core TransferV1. Asset creation is available only to the seeding admin, in ascending order, until coin 100.

Use the V2 client for the existing V2 free and paid histories. Its addresses, instruction bytes, quote domain and IDL remain valid.

## Inventory and randomness verification

For each serial in ascending order, SHA-256 the raw UTF-8 bytes of its published JSON. Starting with 32 zero bytes, compute SHA-256 over the concatenation of ASCII `luster-v3/inventory`, previous hash, serial byte, 32-byte asset address and metadata hash. Coin 100 seals this hash. The receipts commit to the sealed inventory and their queue positions before ORAO returns any output. Metadata uses schema `luster.demo-coin/1`. The manifest records the asset addresses, names, JSON and image hashes and mint signatures. The JSON and the image bytes can be checked again after mint. [Schema and English trait definitions](https://github.com/luster-finance/web/blob/982c8599f5d41b2a9cf291c3530035ab9df01af6/docs/inventory-v3.md)

The request seed is SHA-256 over ASCII `luster-v3/request`, the inventory hash and the receipt PDA. The program creates the ORAO request by CPI in the reservation transaction. A previously requested seed fails the entire transaction. Each authorized provider signs the seed using Ed25519. ORAO verifies those signatures and XORs the responses from a Byzantine quorum. The V3 program reads the fulfilled account owned by the pinned provider and checks its seed and client. [ORAO protocol](https://orao.network/solana-vrf) · [CPI SDK and account format](https://github.com/orao-network/solana-vrf/tree/d274a8e55e356e5148467c95009534dbb2c5bdd6/rust/sdk)

Settle receipts in ascending sequence starting at zero. Set the initial availability bitmap to the low 100 bits set. At each receipt, hash ASCII `luster-v3/select`, the 64-byte ORAO output and a little-endian u32 counter starting at zero. Read each hash as eight little-endian u32 candidates. With N remaining assets discard values below `2^32 mod N`. For the first accepted candidate, take the element at zero-based `candidate mod N` in the ascending list of available serials. Increment the counter only if all eight candidates are rejected. Verify the receipt's pre-draw bitmap, selected serial and corresponding Core transfer, then clear that serial's bit. The sampling method avoids modulo bias.

Collector Crypt describes an operator's RFC 9381 ECVRF, weighted tiers, per-tier Merkle pools, a Feistel walk and an award commitment. Its public verifier checks proof math and on-chain commitment fields. V3 borrows the commitment and replay model, uses an external oracle quorum, fixes a single inventory edition and samples uniformly without replacement. Fixed FIFO admission order removes the settler's choice of which received result gets first access to inventory. [Collector Crypt specification](https://docs.collectorcrypt.com/gacha/vrf) · [Public verifier implementation](https://github.com/collectorcrypt/cc-vrf/blob/main/packages/vrf-client/src/verifyEndToEnd.ts)

Trust assumptions include the Solana chain, deployed program upgrade authorities, and ORAO's quorum and transaction ordering. ORAO's actual signing subset can affect its XOR output. An oracle outage stalls the queue, including paid reservations, until fulfillment resumes. There is no timeout reroll, admin substitution or cancellation. A dedicated Devnet deployment and standard cryptographic primitives do not establish an independent audit of this application.

The browser uses SHA-256 from noble-hashes 1.8.0. Cure53 reviewed the hashing library at version 1.0.0. The deployed ORAO binary and this draw program have no independently established audit coverage here. [Hash library audit scope](https://github.com/paulmillr/noble-hashes#security)

## Reproduction

- `just check-nft` runs the legacy tests plus the 100-asset flow. The local validator loads a hash-pinned copy of the Devnet ORAO executable with a local signing authority. It exercises paid and free requests, reverse fulfillment, retries, FIFO transfer and exhausted reservations.
- `bun scripts/inventory-devnet.mjs metadata` checks all live JSON documents and image bytes without a wallet.
- `just deploy-devnet-inventory` verifies the cluster genesis and V3 program key before deployment. `just seed-devnet-inventory` resumes from the sealed prefix and checks each confirmed creation against finalized Core accounts. Use dedicated test keys listed in the environment example.
- `just verify-devnet-inventory` reads the finalized collection, inventory, current asset accounts and published media. Use the before-draw snapshot to distinguish initial escrow ownership from later transfers.
- `bun scripts/verify-inventory-draw.mjs <receipt>` reconstructs the selected serial, checks the preceding Core mint and escrow transfer, verifies every individual Ed25519 contribution against the captured Devnet provider authorities, and recombines them. Historical transactions must be available on the RPC. For later provider key rotations use the authority set in force at fulfillment.
