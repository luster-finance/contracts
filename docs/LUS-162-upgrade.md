# LUS-162 Gacha upgrade

The release requires both LUS-162 pull requests and the local validator rehearsal. The Devnet commands below require a separate rollout decision. The rehearsal uses loopback, a new ledger and throwaway signers under Agave 4.4.2.

**The upgrade was carried out on 2026-12-25. Do not repeat it.** The results are in the [deployment record](LUS-97-devnet-deployment.md#upgrade-of-2026-12-25). The commands stay here for the recovery build and as the base for a later upgrade.

## Never return to the previous build

After the upgrade, do not install the previous Gacha build again (SHA-256 `d499659a6b32b78753c0efb525b1decda03c37df586aad8d3e044112f3b9b407`). Anyone can close a finished ticket on the new build. The previous build does not bind a request ID to the expiry of its quote, so it would let a closed ticket be created again at the same address. One closed ticket is enough, and closing cannot be ruled out once the upgrade has landed.

[deploy-gacha.ts](../scripts/deploy-gacha.ts) refuses that hash as a new build. Do not go around it with `solana program upgrade` or `solana program deploy`. Use one of these instead:

- To stop closures, install [the recovery build](#replace-the-program-with-the-recovery-build). It keeps the check of the request ID and has no close instruction.
- For any other fault, stop issuing quotes, correct the program and upgrade to a reviewed build that keeps that check.

## Rehearse locally

1. In a separate checkout of deployment source commit `5f2c8e35a773c09220bad0a7f049ccc28956f321`, run `just --no-dotenv build`. Preserve the 555,576-byte Gacha build with the SHA-256 above for the starting program. The validator checks the hash before starting. See the [deployment record](LUS-97-devnet-deployment.md).
2. In the LUS-162 checkout, run `just --no-dotenv test-gacha-upgrade /path/to/previous/gacha.so`. The recipe builds both release artifacts. On one validator it interrupts an upload, fails to recover it with the wrong key, recovers it, writes it again with another interruption, upgrades the program and installs the recovery build. Preserve stdout as evidence. It records binary hashes and sizes, transaction signatures, balance changes, fees, rent, spill and phase durations.
3. Compare the baseline and current `target/deploy/payments.so` with `cmp`. `just verify` checks the generated IDLs against the checked-in IDLs and drivers. To isolate the ABI diff, run `bun test tests/unit/gacha-abi.test.ts`.

The rehearsal measures purchase intake stop, expiry wait, program upgrade, test purchase, refund, closure and resumption. Intake stop is represented by stopping quote issuance in the rehearsal. Deployment timing for Web and the settlement worker is measured separately. The remaining-stock estimate of 91 prizes already includes the winning test purchase.

## Upgrade Devnet

Run the steps in order in one bash or zsh shell, because later steps use the variables of earlier ones. Stop at the first command that fails or prints another value than described. Every program command is safe to repeat.

### Before you start

Continue only when every row is deployed and checked. The new program refuses a purchase whose request ID does not start with the expiry of its quote, and older readers stop at a closed ticket.

| Deployed | Check |
| --- | --- |
| The indexer, built from the approved commit ([step 5](INDEXING.md#cursor-recovery-and-rollout)), only where one runs. None was deployed on 2026-12-24, and the public web reads its own index instead. | `GET /health` of the indexer returns 200, and its service runs that commit. An older indexer stops at the first closed ticket. |
| The settlement worker with the returns, and `CLOSE_TICKETS` at `off` ([stage 1](SETTLER.md#turn-on-the-returns)) | `status` answers `open`, read [as a tester](SETTLER.md#automatic-stop-and-resume) while web issues quotes to testers only. The log shows no `invalid-setting` after the next cron run. Directly before step 4, `scripts/check-old-proofs.ts`, run as in stage 1, shows `proof: yes` for every ticket. The upgrade does not wait until these proofs are public. An older worker cannot read a closed ticket and stops accepting purchases. |
| Web with the new request IDs | Make one purchase on the deployed web and enter its ticket address below. `timed` must be `true`. With an older web every purchase fails with `InvalidRequestId` after the upgrade. |

The index of web is not a condition, because it does not read tickets. The person who releases web reads its state, the object `index` in the public inventory answer of web, before the upgrade, after it and after the first close. `ageMs` must be below 120,000, `backlog` 0 and both errors `null`. The close itself does not appear there.

```sh
read -r ticket
bun --env-file=/dev/null -e "
import { Connection, PublicKey } from '@solana/web3.js';
import clusters from './client/clusters.json';
import { readEcvrfDraw } from './client/gacha.mjs';
const connection = new Connection(clusters.devnet.rpc, 'finalized');
const { data } = await readEcvrfDraw(connection, { ticket: new PublicKey(process.argv[1]) });
const purchased = await connection.getBlockTime(data.requestSlot);
if (purchased === null) throw new Error('The RPC did not return the time of the purchase');
const expiry = Number(Buffer.from(data.requestId, 'hex').readBigInt64LE());
console.log({ purchased, expiry, timed: expiry >= purchased && expiry <= purchased + 3600 });
" "$ticket"
```

The settings of the worker are described in [its guide](SETTLER.md#settings).

### 1. Prepare the shell and the builds

Use the operator's clone at the approved commit and Agave 4.4.2, as in [step 1 of the deployment](LUS-97-devnet-deployment.md#1-build-for-the-new-program-id). Do not rebuild until the upgrade is finished.

```sh
ulimit -c 0
umask 077
solana --version
just --no-dotenv build build-gacha-recovery
rpc=https://api.devnet.solana.com
admin=2KTk6hE1Gvp8WEF8bqY74D74Xxdk4N9yAMz2xwLYxjWo
program=GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6
prior_sha=d499659a6b32b78753c0efb525b1decda03c37df586aad8d3e044112f3b9b407
new_sha=$(shasum -a 256 target/deploy/gacha.so | cut -d' ' -f1)
recovery_sha=$(shasum -a 256 target/deploy/gacha-recovery.so | cut -d' ' -f1)
echo "new $new_sha recovery $recovery_sha"
```

Both printed hashes must equal the hashes that were approved with the rehearsal of this commit. `prior_sha` is the build that runs now. The commands compare it with the finalized program.

Enter the path of the admin's keypair file and two new paths for the buffer keys. A `PRIVATE_KEY` in `.env` is not enough here. All three files stay outside the checkout with mode 600, in a folder with mode 700. Enter the lines one at a time, so that the paths do not enter the shell history:

```sh
read -r DEMO_PAYER
read -r normal_buffer
read -r recovery_buffer
export DEMO_PAYER
```

Create one buffer key for the update and another one for the recovery build. The command refuses to overwrite a file. Keep both until the last step, because a resume and a recovery need them. Record the two public addresses that the loop prints:

```sh
for key in "$normal_buffer" "$recovery_buffer"; do
  solana-keygen new --config /dev/null --no-bip39-passphrase --silent --outfile "$key"
  chmod 600 "$key"
  solana-keygen pubkey "$key"
done
export GACHA_BUFFER="$normal_buffer"
```

`GACHA_BUFFER` selects the key that a command uses. Without the last line, Bun would take the value from `.env`. Set it before each stage as shown below, and compare the line `Buffer address` of every command with the recorded address.

### 2. Calculate the cost

Directly before the deployment, take one new pair of values in lamports: the settled cumulative spend, and the balance of the admin wallet at the same finalized slot. The coordinator of LUS-162 provides the pair after the trial purchase of LUS-197. Take the pair while no buffer is open. If one is open, add its lamports to the recorded balance, because they come back or are used by the upgrade. The first command of [the last block about recovery](#recover-an-unfinished-buffer) lists the open buffers. Enter the spend, then the balance:

```sh
read -r recorded_spend
read -r recorded_balance
spent=$(bun scripts/deploy-gacha.ts upgrade-spend "$recorded_spend" "$recorded_balance")
echo "$spent"
bun scripts/deploy-gacha.ts upgrade-costs "$spent"
```

Always replace both values together. Do not add later costs to an older spend: what left the admin wallet after the old slot would count twice, because `upgrade-spend` already adds the difference to `recorded_balance`. If another wallet pays for something after the slot of the pair, or the admin receives SOL from outside, take a new pair and repeat this block.

`upgrade-spend` prints one number: the recorded spend plus what has left the admin wallet since. The cumulative spend was 1,727,622,843 on 2026-12-24, with the actual costs of LUS-190. All upgrade commands refuse a smaller value, so an older pair fails here. The lamports in the buffer that `GACHA_BUFFER` selects are left out, because the budget adds the whole buffer. A buffer of another key counts as spent.

The command fails when the wallet and the selected buffer hold more than `recorded_balance`, and prints both values. Then nothing can be sent, because `spent` is empty. Look for a missing digit, a buffer that was open when the pair was taken, SOL from outside, storage deposits that a test wallet got back and sent to the admin, or rent that came back because the rent for a byte fell. For the last three, [correct the recorded balance](#correct-the-recorded-balance). Keep the same pair until the last step, also for a change to the recovery build. That build is smaller, so its upgrade returns rent. If you took a new pair after the update, `upgrade-spend` can therefore fail once the recovery build is installed. In that case run only the last `verify` command.

`upgrade-costs` reads the sizes of both local builds, the size of the finalized program and the current rent. It needs no key and sends nothing. `upgrade.peak` is the highest spend during the update, `recovery.peak` during an immediate change to the recovery build, and `left` is what remains below 3,300,000,000. The command fails when a peak exceeds that limit.

#### Correct the recorded balance

Use this when `upgrade-spend` fails because the admin holds more than the pair explains. You can do it alone and do not need a new pair:

1. List the latest transactions of the admin with `solana --config /dev/null --url "$rpc" transaction-history "$admin" --limit 20`, and read each one after the slot of the pair with `solana --config /dev/null --url "$rpc" confirm -v <signature>`. It shows the balances before and after in SOL. One SOL is 1,000,000,000 lamports.
2. Find the exact amount that came in. For a payment from outside or from a test wallet, that is what the admin received. For a lower rent, it is `before` minus `after` in the line `Verified upgrade`.
3. Leave `recorded_spend` as it is. Add only the confirmed amount to `recorded_balance`, and repeat the block that failed.

Do not add the difference that the error prints. It is too small when the admin has also paid something since, and that payment would no longer count.

Example: the pair is 1,727,622,843 and 13,000,000,000. The admin then paid 10,000,000 and received 1 SOL from outside. The command fails and reports 13,990,000,000 lamports, 990,000,000 more than recorded. The transaction shows 1,000,000,000, so run `recorded_balance=$((recorded_balance + 1000000000))`. The repeated block prints 1,737,622,843, which contains the payment of 10,000,000.

**Returned deposits.** Since the returns run, a test wallet gets the deposits of its purchases back, also of those from before the pair. When it sends its balance to the admin, the admin can hold more than `recorded_balance`. This happened on 2026-12-25 after the last test purchase. Add the whole amount that the test wallet sent, although part of it was spent before the pair. The result is then the spend before that payment. It is never too low, and only leaves less room below the limit.

Example: the pair is 1,750,000,000 and 13,000,000,000. The admin then paid 40,000,000, and a test wallet sent back 60,000,000. The admin holds 13,020,000,000, and the command fails. With `recorded_balance=$((recorded_balance + 60000000))` it prints 1,790,000,000.

To start a new pair afterwards, take this result as `recorded_spend` and the finalized balance of the admin from the same moment as `recorded_balance`, while no buffer is open. In the example that is 1,790,000,000 and 13,020,000,000. Do not subtract the returned deposits from the spend, because the commands refuse a spend below their fixed minimum.

If you cannot confirm the cause, add nothing. [Recover the open buffer](#recover-an-unfinished-buffer) and stop.

### 3. Write the update into its buffer

Purchases stay open during this step. Read the cumulative spend directly before each command that takes it:

```sh
export GACHA_BUFFER="$normal_buffer"
spent=$(bun scripts/deploy-gacha.ts upgrade-spend "$recorded_spend" "$recorded_balance")
echo "$spent"
bun scripts/deploy-gacha.ts write-upgrade-buffer "$new_sha" "$prior_sha" "$spent" normal "$recovery_sha"
```

The command prints `Upgrade cost estimates` and stops before sending if a peak exceeds 3,300,000,000 lamports. The peak covers the update and an immediate change to the recovery build.

Success is the line `Verified buffer` with the address, the lamports and `new_sha`. If the command was interrupted or failed, repeat this whole block with the same buffer key. It sends only the missing writes and does not fund the buffer again. If the terminal was killed, first check that no `solana` process is left. When the buffer is complete, the command sends nothing and prints the same line.

#### When the public RPC refuses the writes

`https://api.devnet.solana.com` accepts about 20 `sendTransaction` calls in ten seconds from one address. Refused calls count too. `solana program write-buffer` opens about 78 connections at once and repeats every refused call, so it can use up the limit by itself and stop making progress. This happened on 2026-12-25. The signs are `429 Too Many Requests`, and a balance of the admin that no longer falls. The number of equal bytes in the buffer misleads, because more than half of the build is zeros, which a new buffer already holds.

Stop the command, check that no `solana` process is left, and repeat the block with fewer connections. What worked was a small proxy on the same computer that starts at most 1.2 new connections a second. It is not part of this repository. It must meet these conditions:

- It listens on `127.0.0.1` only and passes `CONNECT` to `api.devnet.solana.com:443` only. TLS stays closed, so it sees no transaction and no key.
- Only the `solana` command uses it: put a script named `solana` first in `PATH` that sets `HTTPS_PROXY` and starts the real binary. The other commands connect directly.
- It lets connections wait and does not refuse them, and it drops those that the client has given up. Otherwise they use up the rate.
- Only one writer runs. Two at once share the limit and pay for the same writes twice.

At 1.2 connections a second, 295 transactions landed in 11 minutes, about 27 a minute. At 1.8 and more, the writes stalled or were refused again. One transaction writes 960 bytes, so the update took 600 transactions in total, and the recovery build of 558,392 bytes needs about 583. Plan about 23 minutes for it. This is calculated from the measured rate. Write the buffer before purchases stop, and wait at least one minute after the last write before `upgrade`, so that the limit is free again.

Check the content and the authority separately:

```sh
buffer=$(solana-keygen pubkey "$GACHA_BUFFER")
dump=$(mktemp)
solana --config /dev/null --keypair "$DEMO_PAYER" --url "$rpc" program show "$buffer" --output json
solana --config /dev/null --keypair "$DEMO_PAYER" --url "$rpc" program dump "$buffer" "$dump"
shasum -a 256 "$dump"
echo "$new_sha"
```

`authority` must be the admin address and the two hashes must be equal.

### 4. Stop purchases and wait

The person who releases web registers four versions before this step and switches to the next one when the operator says so:

| Version of web | Settings | From |
| --- | --- | --- |
| 1. Usual | `QUOTE_BUYERS` is `*`. It accepts request IDs of the old and the new form. | Before the upgrade |
| 2. No quotes | No `QUOTE_BUYERS` | Item 1 below |
| 3. Testers only | `QUOTE_BUYERS` has the addresses of the testers, and `QUOTE_REQUEST_ID` is `timed-only` | [Step 6](#6-test-close-and-count), item 2 |
| 4. Usual after the upgrade | `QUOTE_BUYERS` is `*`, `QUOTE_REQUEST_ID` is `timed-only`, and `DRAW_RENT_RETURN` is not set | The end of step 6 |

After the upgrade in step 5, never switch to version 1 or to another version that issues quotes for request IDs of the old form. The new program refuses those purchases with `InvalidRequestId`. To stop the quotes again, use version 2.

1. Let web switch to version 2, which issues no quotes.
2. Note the time that `bun -e 'console.log(Date.parse((await fetch("https://testnet.luster.finance/api/gacha/status")).headers.get("date")) / 1000)'` prints. It is from the clock of Cloudflare, where the worker runs, because a local clock can be ahead. Directly after that, set `MANUAL_STOP` to `1` in the settlement worker and deploy it, as in [its guide](SETTLER.md#automatic-stop-and-resume).
3. Continue only when web issues no quote and the worker itself shows the manual stop: after the noted time, `manual-stop` is in its log, or `manualStopSince` in its state file is later than that time. An older entry belongs to an earlier stop. The log must also show no `manual-stop-ended` after it. Look at the log first, because the state file can follow [up to ten minutes later](SETTLER.md#automatic-stop-and-resume). If a manual stop was already active before the deployment, the worker keeps its older time and logs nothing new. Then empty `MANUAL_STOP`, deploy, wait for `manual-stop-ended` and repeat item 2. Read the file with `bunx wrangler r2 object get luster-ecvrf-checks/settler-state/EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG/GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6/FsgT28siLi3KPdoowNciQfgfVtBXXs9QV3n6xmxVXUMw.json --remote --file settler-state.json`. The public `status` is not enough, because it also answers `stopped` to everyone while web issues quotes to testers only.

The worker accepts no quote that expires more than 120 seconds ahead, so this is an upper bound for the newest one. The other 60 seconds are a margin, because a local clock that is behind the clock of the worker would end the wait too early.

```sh
last_expiry=$(($(date +%s) + 120 + 60))
until bun scripts/check-upgrade-ready.ts "$last_expiry"; do sleep 10; done
```

[check-upgrade-ready.ts](../scripts/check-upgrade-ready.ts) reads finalized accounts and prints them. The loop ends with `"ready": true` when all of these hold:

- `chainTime`, the finalized clock that the program reads, is later than `lastExpiry`.
- `pending` is empty.
- `unpaidRefunds` contains no refund without a known reason. The only known reason is `belowMinimum`: the buyer's wallet would stay below the minimum balance, so the payment fails. Record the ticket, buyer and amount of such a refund and pay it after the upgrade.

If a pending ticket or a refund stays, interrupt the loop and find the cause. Do not upgrade.

### 5. Upgrade and verify

```sh
spent=$(bun scripts/deploy-gacha.ts upgrade-spend "$recorded_spend" "$recorded_balance")
echo "$spent"
bun scripts/deploy-gacha.ts upgrade "$new_sha" "$prior_sha" "$spent" normal "$recovery_sha"
verified=$(bun scripts/deploy-gacha.ts verify "$new_sha" normal)
echo "$verified"
upgrade_slot=$(echo "$verified" | awk '/^Verified at finalized/ { print $NF }')
echo "$upgrade_slot"
```

`Verified upgrade` gives the slot and the returned lamports (`spill`), and `Upgrade signature` the transaction. `upgrade_slot` is the last value of the line `Verified at finalized`, and the count below starts there. If `upgrade` was interrupted, repeat the block. When the program already has the build, it sends nothing.

If the answer to `upgrade` was lost, the repeated command prints `Upgrade signature unknown` and no returned lamports. Read both from the finalized history. This needs no key and sends nothing. Replace `<buffer address>` with the public address that you recorded in step 1:

```sh
bun --env-file=/dev/null -e "
import { Connection, PublicKey } from '@solana/web3.js';
import clusters from './client/clusters.json';
import { readTransaction } from './client/gacha.mjs';
const [buffer, slot] = process.argv.slice(1);
const connection = new Connection(clusters.devnet.rpc, 'finalized');
const history = await connection.getSignaturesForAddress(new PublicKey(buffer));
const landed = history.filter((entry) => entry.err === null && entry.slot === Number(slot));
if (landed.length !== 1) throw new Error('Found ' + landed.length + ' transactions of the buffer in this slot');
const [{ signature }] = landed;
const transaction = await readTransaction(connection, signature);
if (transaction?.meta == null) throw new Error('The RPC did not return ' + signature);
const { preBalances, postBalances, fee } = transaction.meta;
console.log({ signature, slot, returned: postBalances[0] - preBalances[0] + fee });
" "<buffer address>" "$upgrade_slot"
```

The upgrade uses up the buffer, so it is the transaction of the buffer in `upgrade_slot`. `returned` is what the admin received, without the fee, and equals `spill`. For the recovery build, use the address of its buffer and the slot that its `verify` prints instead of `$upgrade_slot`.

If the upgrade cannot be completed, [recover the buffer](#recover-an-unfinished-buffer).

### 6. Test, close and count

1. Empty `MANUAL_STOP` and deploy the worker, as in [its guide](SETTLER.md#automatic-stop-and-resume). Its log must show `manual-stop-ended`. Do not return web here. Item 2 switches it.
2. Let web switch to [version 3](#4-stop-purchases-and-wait), which issues quotes to the testers only. Everyone else still gets none. `curl -H "x-draw-buyer: <public address of the tester>" https://testnet.luster.finance/api/gacha/status` must answer `open`. Without the header it answers `stopped` until purchases resume for everyone. The header changes the answer only after [web #125](https://github.com/luster-finance/web/pull/125) is released. An earlier web answers everyone the same, so its answer does not confirm this step.
3. Make the test purchases and confirm a win and a refund. The refund uses [the refund drill](SETTLER.md#refund-drill), which also stops the pool. After the refund is paid, empty `REFUND_DRILL`, set `RESUME_STOP` to the number of the incident and deploy the worker, as in [Automatic stop and resume](SETTLER.md#automatic-stop-and-resume). The same command with the header must answer `open` again.
4. Set `CLOSE_TICKETS` to `allowlist` and `CLOSE_TICKET_PURCHASES` to the signatures of these purchases, and deploy the worker, as in [stage 2 of the returns](SETTLER.md#turn-on-the-returns). Confirm that both accounts of each ticket are closed.

Then count the finalized closures since the upgrade. Use an RPC with the full history. Its URL can contain a key, so it is not shown while you enter it:

```sh
read -rs GACHA_READ_RPC
export GACHA_READ_RPC
bun scripts/count-ecvrf-closures.ts "$upgrade_slot"
```

`count` is the number of closed tickets. Repeat the last command until it is at least the number of test purchases. A close appears only after it is finalized.

The command exits with status 2 if the RPC does not serve Devnet, if a transaction is unreadable or if the history has no transaction in `upgrade_slot`, because the upgrade itself is in that slot. Then the count is not usable. Repeat it with another RPC.

When the test purchases are closed and their proofs open, resume purchases for everyone. This does not wait for the proofs of the older tickets:

1. Keep `CLOSE_TICKETS` at `allowlist` and `CLOSE_TICKET_PURCHASES` at the signatures of the test purchases, also in every later deployment of the worker. An empty list is an `invalid-setting` and turns the returns off, so the proofs of the older tickets come later.
2. Let web switch to [version 4](#4-stop-purchases-and-wait). `status` must now answer `open` without the header. New draws are settled, refunded, claimed and proven as before. Their deposits stay in the open tickets, and web does not promise their return yet. One exception: a ticket whose refund waits because the buyer's account cannot receive it can be closed during `allowlist`, also when it is not in the list.
3. Before the next release of web, commit `"QUOTE_REQUEST_ID": "timed-only"` to the `vars` in web's `wrangler.jsonc`. Without it, that release accepts request IDs of the old form again.
4. Set `CLOSE_TICKETS` to `all` in [stage 3 of the returns](SETTLER.md#turn-on-the-returns), after every older ticket has its public proof. The worker then also closes the tickets that were bought in the meantime, and the deposits go to their buyers.
5. When a day has passed without a new `returns-overdue`, web can set `DRAW_RENT_RETURN` to `1`, and the user documentation can describe the return.

At the end, add the new build to the [deployment record](LUS-97-devnet-deployment.md#6-record-the-deployment) and keep the rows of the previous one: the commit, both hashes and sizes, the upgrade signature, `upgrade_slot`, the upgrade authority and the returned lamports. The hash `d499659a…` in that record then no longer describes the running program.

## Recover an unfinished buffer

An unfinished buffer holds about 1.47 SOL. Recover it before you create another one, because two buffers exceed the limit. This also works after the ELF was rebuilt or discarded. `GACHA_BUFFER` must still select the key of that buffer:

```sh
bun scripts/deploy-gacha.ts recover-upgrade-buffer
```

Success is the line `Recovered buffer` with the address and the returned lamports. If the buffer is not found, the command waits about a minute until no transaction of an earlier attempt can land and reads again. If it still does not exist, the command fails and prints the address and its latest transaction. Compare the address with the recorded one:

- Another address: the wrong key is selected. Correct `GACHA_BUFFER` and repeat.
- The recorded address: read the transaction with `solana --config /dev/null --url "$rpc" confirm -v <signature>`. It shows whether the buffer was closed or used by the upgrade. `It has no transaction` means that the buffer was never created.

If the buffer disappears while the command closes it and the close itself fails, the command also fails. It prints the latest transaction of the buffer and the SHA-256 of the program. When that hash is the new build, the upgrade used the buffer. When it is still the previous build, read the printed transaction with `solana --config /dev/null --url "$rpc" confirm -v <signature>`. If it closed the buffer to the admin, the recovery is complete, and only the answer to the command was lost.

If the key file of a buffer is lost, the admin key and the address are enough to close it. The first command lists the open buffers of the admin. Enter the address of the lost one:

```sh
solana --config /dev/null --keypair "$DEMO_PAYER" --url "$rpc" program show --buffers --buffer-authority "$admin" --lamports
read -r lost_buffer
solana --config /dev/null --keypair "$DEMO_PAYER" --url "$rpc" --commitment finalized program close "$lost_buffer" --authority "$DEMO_PAYER" --recipient "$admin"
```

The command waits for `finalized`, because `upgrade-spend` and the other commands read that state. Read `upgrade-spend` again before the next attempt.

## Replace the program with the recovery build

This stops closures and keeps purchases, settlement and refunds. First set `CLOSE_TICKETS` to `off` in the worker and deploy it, as described under [To stop the returns](SETTLER.md#turn-on-the-returns). `main` has `all`, so commit `off` too. The program now has `new_sha`, so that is the previous hash here. Use the second buffer key:

```sh
export GACHA_BUFFER="$recovery_buffer"
spent_after_upgrade=$(bun scripts/deploy-gacha.ts upgrade-spend "$recorded_spend" "$recorded_balance")
echo "$spent_after_upgrade"
bun scripts/deploy-gacha.ts write-upgrade-buffer "$recovery_sha" "$new_sha" "$spent_after_upgrade" recovery
```

If `upgrade-spend` fails because the admin holds more than the recorded balance, do not wait for a new pair. [Correct the recorded balance](#correct-the-recorded-balance) and repeat the block.

The rules of steps 3 and 4 apply here too: repeat the block after an interruption, and stop purchases and wait before the upgrade. Then install and verify it:

```sh
spent_after_upgrade=$(bun scripts/deploy-gacha.ts upgrade-spend "$recorded_spend" "$recorded_balance")
echo "$spent_after_upgrade"
bun scripts/deploy-gacha.ts upgrade "$recovery_sha" "$new_sha" "$spent_after_upgrade" recovery
bun scripts/deploy-gacha.ts verify "$recovery_sha" recovery
```

Confirm that an open purchase can settle or be refunded before purchases resume.
