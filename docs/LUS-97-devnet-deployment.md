# Devnet deployment of the ECVRF Gacha program (LUS-97)

This runbook puts the ECVRF program under a new program ID. It runs in two stages. Stage 1 creates the program, the pool and 100 coins. Stage 2 connects the settlement worker, registers its public key and makes six trial purchases. Each stage needs the owner's approval.

**Both stages were carried out on 2026-12-23. Do not repeat them.** The results are [below](#values-to-publish-after-each-stage). The program was upgraded on 2026-12-25, and [that record](#upgrade-of-2026-12-25) describes the build that runs now. The settings of the running worker are in [wrangler.jsonc](../settler/wrangler.jsonc), and its operation is in [its guide](SETTLER.md).

| Identity | Address |
| --- | --- |
| New Gacha program | `GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6` |
| Payer, pool admin and final upgrade authority | `2KTk6hE1Gvp8WEF8bqY74D74Xxdk4N9yAMz2xwLYxjWo` |
| Devnet genesis hash | `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` |

The recorded program `23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf` and the Payments program and configuration stay as they are.

## Limits

Values marked "estimate" were not measured on Devnet for this build. Stop and ask before sending anything above a limit.

| Value | Estimate | Limit |
| --- | --- | --- |
| `gacha.so` | 555,576 bytes | 764,599 bytes |
| Deployment fees | 6,504,893 lamports with the handover | 10,000,000 lamports |
| Stage 1 | 1,666,981,293 lamports | 2,348,640,400 lamports |
| Stage 2 | 51,359,600 lamports | 51,359,600 lamports |
| Both stages | 1,718,340,893 lamports | 2,400,000,000 lamports |
| Purchase to settlement | 12 to 19 slots, measured in eight purchases on Devnet on 2026-12-23 | See the [trial](#stage-2-settlement-worker-and-trial-purchases) |

The size limit assumes 0.370 SOL for the pool and coins, the highest estimate. With that value both stages cost 1,859,340,468 lamports.

| Stage 1 cost | Lamports |
| --- | --- |
| Program data and program account, returned only when the program is closed | 1,431,475,975 |
| Buffer creation, 644 writes and the deployment | 6,494,893 |
| Handover of the upgrade authority | 10,000 |
| Pool, collection and 100 coins at the length of the live metadata | 229,000,425 |

| Stage 2 cost | Lamports |
| --- | --- |
| Registration of the public key | 520,000 |
| Top-up of the settlement worker | 834,600 |
| Funding of the trial wallet with its fee | 50,005,000 |

The trial wallet was funded on 2026-12-23. The six purchases are paid from it: 17,763,900 for the accounts and fees of the tickets and 720,000 for the price at 120,000 each. What is left goes back to the payer after the trial.

Stage 1 sends 668 transactions: 646 for the deployment, 1 handover, 1 for the pool and 20 for the coins. Stage 2 sends about 22: the funding, the registration, the top-up, the return of the rest, and a purchase, a settlement or refund, and a claim for each of six tickets.

## Stage 1: program, pool and coins

Expect 15 to 40 minutes (estimate). Start only when every condition holds:

- The ID change is merged with green CI, and the working tree is that commit.
- `just --no-dotenv test-deploy` passed for the scripts in that commit, and someone other than their author reviewed them. In CI, `createPool` and `seedCoins` never get as far as sending a transaction, so only this command, started by hand, checks that part.
- The slots from purchase to settlement were measured on local validators. Eight conditions were valid and passed, including no load and one or two lost transactions. Under load, the first three attempts were not valid. [The fourth](https://github.com/luster-finance/contracts/actions/runs/51247895995) was valid and passed: all 30 purchases settled, and the largest value was 21 slots with the finality wait taken out, with a limit of 48. Its result came at 13:45 JST on 2026-12-23. The owner had approved the start of stage 1 without waiting for it, so stage 1 was already complete at 13:29:30. If a valid condition fails, do not start stage 1 before the cause is known. A change of the 96-slot deadline needs an upgrade, whose temporary buffer of about 1.431 SOL does not fit into the total limit.
- The owner approved stage 1.

### 1. Build for the new program ID

The change of the ID is prepared once, in its pull request:

```sh
bun scripts/set-gacha-program.ts GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6
bun run generate:clients
just --no-dotenv test-e2e | tee localnet.log
```

The recorded localnet draws name the program, so take them again from the `observed` field of these lines in `localnet.log`: `ECVRF weighted finalized witness` goes to `tests/fixtures/ecvrf-localnet-proof.json`, and `ECVRF inventory finalized witness` goes to `tests/fixtures/ecvrf-localnet-fixed-proof.json`. Until both are replaced, the tests that replay them fail. Then run `just --no-dotenv verify`. The hashes in [the evidence](LUS-97-evidence.md) belong to the build with the previous ID.

Deploy from the operator's clone, because only that clone has `.env`. Do not change or copy `.env`. Bring the clone to the approved commit without discarding anything:

```sh
git status --short
git branch --show-current
git fetch origin
git merge --ff-only <approved commit>
git rev-parse HEAD
```

`git status` must print nothing, the branch must be `main`, and the last line must be the approved commit. Otherwise stop and ask. Do not use `git checkout --`, `git restore`, `git reset` or `git stash` here.

`justfile` loads `.env` into every command it starts. Always use `just --no-dotenv` in this clone, which overrides that setting. Bun reads `.env` itself when a script needs the payer, so run the scripts below directly.

Every shell that builds, runs localnet or deploys needs Agave 4.4.2 first in `PATH`. Set it for that shell only, and continue only if both `solana` and `solana-test-validator` report 4.4.2. Build in that clone:

```sh
ulimit -c 0
solana --version
solana-test-validator --version
just --no-dotenv build
shasum -a 256 target/deploy/gacha.so
stat -f %z target/deploy/gacha.so
```

`ulimit -c 0` prevents a core dump of a process that holds a key. The SHA-256 must equal the one from the final `just verify` of that commit. It is the approved SHA-256 that the commands below require. If it differs, do not deploy. Do not rebuild before stage 1 is verified.

### 2. Check the keys and the metadata

The scripts read the payer from `.env`. The program key and the buffer key are files outside the checkout, in the same folder with mode 700 and each with mode 600. In bash or zsh, enter these lines one at a time and type the two paths at the prompts, so that they do not enter the shell history, and replace them with placeholders in every record. Repeat this in every new shell:

```sh
read -r GACHA_PROGRAM_KEY
read -r GACHA_BUFFER
export GACHA_PROGRAM_KEY GACHA_BUFFER
```

Create the buffer key once, after stage 1 is approved to start and before the first attempt. The command refuses to overwrite a file:

```sh
umask 077
solana-keygen new --config /dev/null --no-bip39-passphrase --silent --outfile "$GACHA_BUFFER"
```

Keep the buffer key until stage 1 is verified. Without it an interrupted deployment cannot be resumed.

```sh
bun scripts/gacha-devnet.ts metadata
```

This reads the live collection, 100 names and 11 images. The inventory hash must be `102751c72402de97d7a52c481f964ce196964ffa1b8f96864860d80337530251`, as read on 2026-12-23. It covers the serial number, the address and the metadata JSON of each of the 100 coins, but not `collection.json` or the bytes of the images. It depends on the program ID through the addresses. The names and hashes cannot be changed after the coins exist.

### 3. Deploy and hand the authority over

An indexer for this deployment starts at the finalized slot that is recorded here, because Gacha is new and Marketplace is not deployed on Devnet. If Marketplace exists by then, start at [its initialization](INDEXING.md#cursor-recovery-and-rollout) instead.

In the shell that has the two paths, record the output of the first four commands with the deployment: the time, the finalized slot and the two versions, which must be 4.4.2. The script comes last:

```sh
date
solana --config /dev/null --keypair /dev/null --url https://api.devnet.solana.com slot --commitment finalized
solana --version
solana-test-validator --version
bun scripts/deploy-gacha.ts deploy <approved SHA-256>
```

[The script](../scripts/deploy-gacha.ts) works in this order and stops at the first mismatch:

1. It checks the approved SHA-256, the IDL of the build, the fixed program ID, the CLI version, the payer address, the genesis hash, the balance and the limits above.
2. It runs the official `solana program deploy` command with the program key as upgrade authority. The payer key goes to that command once, through standard input. It never appears in a file, an argument or the environment of the command.
3. It gives the upgrade authority to the admin with `SetAuthorityChecked`, which both keys sign. Before sending, it reads the signed transaction back and compares the program, the current authority and the new authority. Here the script itself signs with the key from `scripts/devnet-payer.ts`, not the CLI.
4. If a buffer is left, it prints the address and the lamports of the buffer and fails. Otherwise it reads the finalized upgrade authority and compares the SHA-256 of the deployed bytes with the approved one.

The program key can upgrade the program between steps 2 and 3, normally for a few minutes. After step 3 it cannot. Success is the line `Verified at finalized`. Do not continue without it.

The upload alone took from 6 seconds to 10 minutes in earlier deployments:

| Deployment | Writes | Priority fee | Time |
| --- | --- | --- | --- |
| Gacha, 2026-12-09 | 389 | Yes | 6 seconds |
| Payments, first deployment | 179,320 bytes | No | 581 seconds, with gaps between the writes |

The priority fee and the way the writes were sent probably explain the difference. The RPC and CLI version of those deployments were not recorded. This script pays a priority fee. In the worst case it signs again up to 30 times and stops after 45 minutes.

Use the same buffer key for every attempt. The fee limit counts the earlier writes of that buffer only.

### 4. Create the pool and the coins

```sh
bun scripts/gacha-devnet.ts initialize <approved SHA-256> <approved inventory hash>
bun scripts/gacha-devnet.ts seed <approved SHA-256> <approved inventory hash>
bun scripts/gacha-devnet.ts verify
```

The approved inventory hash is the one from step 2. The first two commands save the creation signatures in `.demo/inventory-mints` and stop before sending anything if they cannot write there. They read the live metadata again, compare all 100 coins with that hash, and repeat the check of the upgrade authority and the program bytes before they send anything. They also stop if the pool and all coins would cost more than 0.370 SOL or if the payer cannot cover what is missing, and they print what was spent. The first one creates the pool and its collection and prints the signature and the finalized collection name. It must be `Luster Coin Pack`. Only then mint the coins. Earlier, 20 transactions took 22 seconds. The last line must report 100 coins in the pool. `seed` also writes the public record [inventory-devnet.json](../client/inventory-devnet.json) with the address, hashes and creation signature of every coin. Commit it. Later runs compare the live metadata with it.

### 5. Confirm that purchases are closed

A purchase needs the `ecvrf-config` account of the pool, and that account does not exist before stage 2. Read it from the chain:

```sh
bun -e "
import { Connection } from '@solana/web3.js';
import clusters from './client/clusters.json';
import { readFixedEcvrfAdmission } from './client/gacha.mjs';
console.log(await readFixedEcvrfAdmission(new Connection(clusters.devnet.rpc, 'finalized')));
"
```

The result must be `open: false` with the reason `unconfigured`.

### 6. Record the deployment

Commit the public receipt with these values for Gacha, and the same for the running Payments program: cluster and genesis hash, program ID, program data address, deployment signature and slot, handover signature, upgrade authority, commit, build command, tool versions, SHA-256 and size of the `.so`, SHA-256 of the IDL. Publish the `.so` of each version and never delete an older row.

Anyone can then compare:

1. The program account names the recorded program data address.
2. The first 45 bytes of that account hold the last deployment slot and the upgrade authority.
3. The remaining bytes, without trailing zeros, have the SHA-256 of a build from the recorded commit.
4. `declare_id!` and the address in the IDL are the program ID.
5. After stage 2, `ecvrf-config` holds the recorded public key and deployment ID.

`solana program dump <program ID> gacha.so` downloads the bytes. The build uses `Cargo.lock`, Agave 4.4.2, platform tools v1.57, `--arch v3` and Anchor 1.2.2. Whether another machine produces the same bytes has not been checked. While an upgrade authority exists, a match describes only the moment of the read.

### Result of 2026-12-23

Stage 1 ran from 13:25:29 to 13:29:30 JST without a stop or a rerun. Every cost equals its estimate:

| Step | Time (JST) | Lamports |
| --- | --- | --- |
| Checks and buffer key | 13:25:29 to 13:25:47 | 0 |
| Deployment and handover | 13:25:52 to 13:26:55 | 1,437,980,868, of which 6,504,893 are fees |
| Pool and collection | 13:27:20 to 13:27:45 | 9,457,825 |
| 100 coins in 20 transactions | 13:27:57 to 13:28:51 | 219,542,600 |
| Total | | 1,666,981,293 |

The finalized slot just before the deployment was 536103571. An indexer for this deployment starts there. At slot 536104456 the names, URIs and collection of all 100 coins matched the live metadata, the pool held all of them, and its root was the approved inventory hash. Purchases were closed with the reason `unconfigured`. The published values are [below](#after-stage-1).

### Upgrade of 2026-12-25

The upgrade of LUS-162 followed [its runbook](LUS-162-upgrade.md). It adds the instruction that closes a finished ticket and returns the deposit to the buyer. The program ID, the pool, the coins, the registered key and the Payments program did not change. The rows of the first deployment stay [below](#after-stage-1), but their SHA-256 no longer describes the running program.

| Value | Result |
| --- | --- |
| Program ID | `GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6` |
| Source commit | `a1fce2e5d0a93d4821af5291708845934e5890d6` |
| SHA-256 of `gacha.so` | `8c0ac0ffa6b2b152fba638c2d2d3ede97b836beed7b25bb81a94e0a2c869f871`, 569,824 bytes |
| SHA-256 of `gacha-recovery.so`, built and not installed | `d5917131e51cce7f1ef3933a79a80857c46721bf2fd5c54b133d7be3bf80afc7`, 558,392 bytes |
| SHA-256 of the IDL, `client/idl/gacha.json` | `0c0bc0f1d904aed3313335fd593bc25cfcb013298dabf0552f5e231ba751a02d` |
| Build command and tools | `just --no-dotenv build build-gacha-recovery`, Agave 4.4.2, on macOS on arm64 |
| Upgrade transaction and slot | `tjo6RdbsfAWBMssdqjUbV5yXBdTQ8WF9kPff2ZbidgCkxXjeHfwkN9LU3nr2MyXFZTXZR2zUW3Jx9kY3zPpmnJC`, 536888631 |
| Upgrade authority | `2KTk6hE1Gvp8WEF8bqY74D74Xxdk4N9yAMz2xwLYxjWo`, as before |
| Comparison with the build | `deploy-gacha.ts verify` matched the finalized bytes at 17:41 and 18:36 JST. No buffer was left. |

| Cost | Lamports |
| --- | --- |
| Buffer | 1,467,721,675, used up by the upgrade |
| Returned by the upgrade (`spill`) | 1,431,033,075 |
| Rent of the program data, before and after | 1,431,053,675 and 1,467,742,275 |
| Fees of the buffer | 3,037,403 |
| Fee of the upgrade | 5,000 |
| Spent for good or held by the larger program | 39,731,003 |

| Step | Time (JST) |
| --- | --- |
| Write the buffer. The public RPC [refused many writes](LUS-162-upgrade.md#when-the-public-rpc-refuses-the-writes), and the write was interrupted and resumed several times. | 15:28:30 to 17:27:37 |
| Purchases stopped | 17:36:03 |
| Worker stopped, then no quote and no ticket was open | 17:36:17, 17:40:55 |
| Upgrade verified | 17:41:03 |
| Worker resumed, testers could buy | 17:41:49, 17:42:08 |
| Test purchases: one win, and one refund with the drill | 17:43 and 17:46 |
| Stage 2 of [the returns](SETTLER.md#turn-on-the-returns): both tickets closed by `27RNVEY12d36omtWm8QWAK2aUeyKQnBdQqTTRePnrPzPuWYfzzBvG8TzMrk3YDzbNA3TGaKYFs6gU9x2ZRhFbvsK` | 17:47:40 |
| Purchases open for everyone again, 12.5 minutes after the stop | 17:48:34 |
| Stage 3: the 23 older tickets closed in four transactions, each once and the oldest first | 18:10:52 to 18:11:38 |
| One more win, returned by itself 93 seconds after its purchase | 18:35:27 |

Each closed ticket returned 2,940,650 lamports to the buyer on the ticket, and its public proof still verified afterwards.

## If stage 1 fails

"Rerun" means the deploy command of step 3 with the same two paths. It reads the chain and continues. After an interruption it waits for a safe point. When it stops, it prints the current upgrade authority, the buffer address and the lamports in the buffer.

| State | Action |
| --- | --- |
| Stopped during the upload | Rerun. It first waits about a minute until no earlier transaction can land. Then it sends only the missing writes. |
| Deployed, handover failed | Rerun. Only the handover is repeated. Do not run `solana program deploy` by hand, because it would write the whole program again as an upgrade. |
| The computer or the script was killed | Wait two minutes, check that no `solana` process is left, then rerun. An earlier rerun can count the same writes twice and stop at the fee limit with `Nothing was sent`. Nothing is lost. Wait two minutes and rerun. |
| Another authority or other bytes | Stop. Do not create the pool. Ask before the next step. |
| The deployment is given up before the program exists, or a buffer is left after it | The same command with `close-buffer` in place of `deploy` returns the lamports in the buffer, about 1.431 SOL, to the payer. The fees that were paid are lost. |

If the pool or coin commands stop, rerun the same command. It continues after the last coin on chain.

A mistake in the program can be corrected by an upgrade. A mistake in the pool, the collection or the registered key cannot, because each program ID has one fixed pool. A new program ID costs stage 1 again. Closing the previous program returns about 1.431 SOL, about 0.23 SOL stays spent, and a closed ID can never be used again. Closing needs its own approval.

## A later upgrade

The deadline of the fixed pool is the constant `FIXED_TIMEOUT` in `programs/gacha/src/ecvrf.rs`, and the SDK repeats it. Each ticket stores the deadline it was accepted with. A change therefore needs an upgrade of the program and the SDK. The program ID, pool, coins and registered key stay usable. A change of the settlement worker alone needs no upgrade.

An upgrade needs a buffer for the new build for as long as it runs. For the LUS-162 build that is about 1.47 SOL. On success the rent of the old build, about 1.43 SOL, returns. About 6,500,000 lamports in fees do not. A larger program also keeps the rent for its added bytes. The `deploy` command of this script refuses an existing program. Use the separate upgrade commands and [their runbook](LUS-162-upgrade.md), which also forbids a return to this build. Each upgrade needs its own approval.

## Stage 2: settlement worker and trial purchases

**Stage 2 was carried out on 2026-12-23. Do not repeat it.** A new deployment ID in step 5 would no longer match the registration, which cannot be changed, and the worker would refuse reservations. The registered values are [below](#after-stage-2).

Expect 30 to 60 minutes up to the registration and 15 to 30 minutes for the trial (estimate). The wait for the Web quote service is not included. Start only when every condition holds:

- Every check of stage 1 passed.
- The settlement worker is merged with green CI.
- An authenticated Devnet RPC is registered for the worker. The published limits of the keyless ones are too low. The Cloudflare account already has the paid Workers plan, so no other subscription is needed.
- The owner approved stage 2.

The [guide of the settlement worker](SETTLER.md) describes each setting. Keep this order:

1. Deploy the worker without secrets. It refuses every reservation.
2. Generate and store its keys with the worker's own script. It passes them through standard input and prints only names and public keys. Record those.
3. Store the RPC URL as a secret.
4. Run the prover check and verify its proof against the recorded public key.
5. Create the deployment ID, which is public: `openssl rand -hex 32`. Record it, and write it and the public key into `ECVRF_DEPLOYMENT_ID` and `ECVRF_PUBLIC_KEY` in `settler/wrangler.jsonc`.
6. Check the reads of the RPC as in step 12 of the worker's guide. Then register both. This cannot be undone or repeated:

   ```sh
   bun scripts/enroll-ecvrf.ts <deployment ID> <public key> <prover check number> <proof>
   ```

   [The script](../scripts/enroll-ecvrf.ts) verifies the proof of step 4 and compares the values with the settings of the worker before it uses the network. Then it checks the genesis hash, the payer, its balance and the pool admin, reads the signed transaction back, sends it, and compares the finalized account. If the same values are already registered, it sends nothing and succeeds. If others are, it stops.
7. Repeat the read in step 5 of stage 1. `open` must now be `true`.
8. Follow step 11 of the worker's guide: fill in the remaining settings, fund the fee payer and deploy the worker again from the same file. Its balance may be at most 829,600 lamports. The public Devnet RPC refuses airdrops, so follow the [guide for the balance](SETTLER.md#balance), and ask before using the admin's balance.

Start the trial only after the Web quote service is live and issues quotes to nobody but the trial wallet and the owner's wallet. Then repeat step 12 of the worker's guide and follow step 13. Buy five coins, one at a time, and subtract the slot of each purchase from the slot of its settlement. Subtract nothing for the finality wait:

| Result | Action |
| --- | --- |
| All five are at most 48 slots | Continue. |
| One is 49 to 72 slots | Do not open reservations to buyers. Decide with the owner first. |
| One is 73 slots or more, or is refunded after the deadline | The worker stops by itself. Find the cause before it is resumed. |

For the sixth purchase, set `REFUND_DRILL`, confirm the refund after the deadline and the claim, and then resume the worker as its guide describes. On 2026-12-23 one Devnet slot took about 0.24 seconds, so 96 slots are about 23 seconds.

After the last claim, return the rest of the trial wallet to the payer. Record the signature and the returned lamports, and report the total cost before and after the return.

| Failure | Action |
| --- | --- |
| The worker or its proof check fails | Do not register the key. Purchases stay closed. Fix the worker and repeat the check. |
| A wrong key was registered | Stop. A new program ID is needed. |
| A purchase does not settle | The ticket can be refunded after its deadline. Set `MANUAL_STOP` and find the cause. |

## Open points

- Whether two machines build the same bytes, and whether `solana-verify` supports this toolchain.

## Values to publish after each stage

Docs and Web take these public values from one list. Fill it from finalized reads, not from notes, and leave a value empty if a read fails. Write no key path into it.

### After stage 1

`bun scripts/deploy-gacha.ts verify <approved SHA-256>` compares the finalized authority and program bytes with the approved build. Its output gives the program ID, the deployment slot, the upgrade authority and the SHA-256. `bun scripts/gacha-devnet.ts verify` compares the pool and the 100 coins with the live metadata. Both must pass. The signatures are in the output of the deployment and pool commands. Read the addresses and the root from the chain:

```sh
bun --env-file=/dev/null -e "
import { Connection, PublicKey } from '@solana/web3.js';
import clusters from './client/clusters.json';
import { collectionAddress, ecvrfConfigAddress, gachaProgram, poolAddress, readPool } from './client/gacha.mjs';
import { paidConfigAddress } from './client/payments.mjs';
const connection = new Connection(clusters.devnet.rpc, 'finalized');
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const pool = await readPool(connection);
if (pool === null) throw new Error('The pool is not finalized');
console.log({
  genesisHash: await connection.getGenesisHash(),
  program: gachaProgram.toBase58(),
  programData: PublicKey.findProgramAddressSync([gachaProgram.toBuffer()], loader)[0].toBase58(),
  pool: poolAddress.toBase58(),
  collection: collectionAddress.toBase58(),
  paymentsConfig: paidConfigAddress.toBase58(),
  ecvrfConfig: ecvrfConfigAddress(poolAddress).toBase58(),
  inventoryRoot: Buffer.from(pool.root).toString('hex'),
  coins: pool.seeded,
});
"
```

`inventoryRoot` must equal the inventory hash of step 2 of stage 1. `ecvrfConfig` is only an address until stage 2 creates the account.

| Value | Result |
| --- | --- |
| Program ID | `GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6` |
| Program data address | `CpxFYBoZi33sQSA8G9sqPat1URELQLZScmDK3itNxzr4` |
| Deployment transaction and slot | `t4mpjoF4nhqjPVW3ijRBPZB5HqKzikRAYNkogSdMS9CdD3bqvnPL3WSguNb25uLuTNhnRZ4D386cpvp1KnN24oX`, 536103704 |
| Handover transaction | `6nVfUCJFA4iyxyMydhK1EvyRQVCVozwFeSe6uBBFUQAzrrJJ3wowXtDDegG4PJUgNpMdyhqR7CxdkfjUxGAUpgr`, slot 536103744, to `2KTk6hE1Gvp8WEF8bqY74D74Xxdk4N9yAMz2xwLYxjWo` |
| Pool creation transaction | `huCu3W2DBxptmTzHMkpbxGUmKei3xToPUa9hCKWNj57SynQXM4aFzJbUz3jkeqD9VupaxEzBRMHQukqybcRtHzD`, slot 536104020 |
| Pool address | `FsgT28siLi3KPdoowNciQfgfVtBXXs9QV3n6xmxVXUMw` |
| Collection address | `ZB2MdWm4LwGpuJqZLBBFyoN6tz1CLzD7bZEE8gin3pb` |
| Payments configuration address | `AwHDVNPHkf2mTVbNaMD2yic3iVwxiRcKks16a6WQFBTr` |
| ECVRF configuration address | `CtCivb3rFqBu9gat9rPsa8uRAwkaUd6EH6jZyQTk3coP`, created in stage 2 |
| Inventory root (`inventoryRoot`) | `102751c72402de97d7a52c481f964ce196964ffa1b8f96864860d80337530251` |
| Source commit | `5f2c8e35a773c09220bad0a7f049ccc28956f321` |
| SHA-256 of `gacha.so` until [the upgrade of 2026-12-25](#upgrade-of-2026-12-25) | `d499659a6b32b78753c0efb525b1decda03c37df586aad8d3e044112f3b9b407`, 555,576 bytes |
| Comparison with the source: commands, time and result | The build of the source commit at 12:47 JST has this SHA-256. `deploy-gacha.ts verify` matched it with the finalized bytes at 13:26:59 JST. At 13:29:29 JST the file from `solana program dump` was identical to the build under `cmp`. The build machine was macOS on arm64. |

To compare with the source, build the recorded commit as in step 1 of stage 1 and run `shasum -a 256 target/deploy/gacha.so`. Then run the `verify` command above with that hash. It reads the deployed bytes from the chain. State which machine type built it, because a second machine has not been checked.

### After stage 2

The output of the registration gives its transaction. Pass the ticket address of one settled trial purchase:

```sh
bun --env-file=/dev/null -e "
import { Connection, PublicKey } from '@solana/web3.js';
import clusters from './client/clusters.json';
import { ecvrfConfigAddress, poolAddress, readEcvrfDraw } from './client/gacha.mjs';
import { readEnrollment } from './scripts/enroll-ecvrf.ts';
const connection = new Connection(clusters.devnet.rpc, 'finalized');
const enrollment = await readEnrollment(connection);
if (enrollment === null) throw new Error('The registration is not finalized');
console.log({ ...enrollment, ecvrfConfig: ecvrfConfigAddress(poolAddress).toBase58() });
const { data } = await readEcvrfDraw(connection, { ticket: new PublicKey(process.argv[1]) });
if (data.status !== 'settled') throw new Error('The purchase is ' + data.status);
const { position, slot, signature, record } = data.ecvrf.settlement;
console.log({ ticket: data.id, record, coin: position, settledSlot: slot, settlement: signature });
" <ticket address>
```

| Value | Result |
| --- | --- |
| Public key of the proofs | `65230824af49b0a0ad4e240743588ed525f9096a5bb1d790164cbb41fb29e453` |
| Deployment ID | `3a50a4c1439ba524f8b8fed6547457f5219601dc364dff9443628873373d9552` |
| Registration account (`ecvrfConfig`) | `CtCivb3rFqBu9gat9rPsa8uRAwkaUd6EH6jZyQTk3coP` |
| Registration transaction | `616vtWrCt3UAEBEKLTCLPtmLbUeAfvtfshBc65YvmmMFdNo37xVNeSf7JJNDGsXB6eJ5KY8CUpUwvefGxNyNPogx`, slot 536119933 |
| Settled purchase: ticket address | `8z84PBWZp4rokFaS3me2UJ4hJ5WHu6uPvPKYbuYLanoR` |
| Settled purchase: record address | `6af4x1hsLPDPUVr9BMufsYmyoy8k8MGes2pePHscFEXw` |
| Settled purchase: coin number | 83 |
| Settled purchase: slot and settlement transaction | 536134316, `5hAR45WhAVN51GXsHfkFRpU6GYSX9SFbgqqk6VUsxYrCZ5UP2baFQXndRaXM96pYYUtNu4a9asrnNMECpGoLPfzf` |
