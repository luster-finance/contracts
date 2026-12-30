---
name: gacha-formal-verification
description: Maintain the Gacha Kani proofs when changing selection, machine inventory, policy validation, ticket and buyback arithmetic, or the settlement, refund, claim and close of a purchase.
---

# Gacha formal verification

Use the [coverage table](#coverage) when a diff changes a listed function, its input guarantees, or the Gacha build. Start with `git diff <base>...HEAD -- programs/gacha programs/payments Cargo.toml Cargo.lock .github/gacha-proofs`. Keep proof code under the `cfg(kani)` module at the end of `programs/gacha/src/lib.rs`. Keep existing source line numbers where possible. Anchor includes error locations in the program binary.

## Run and read the checks

Kani runs only on GitHub Actions. A result holds only for the commit of its run. This repository and its Actions logs are public, so the public log has only the number of each result.

1. Open or update a ready PR to start the [Contracts workflow](../../../.github/workflows/check.yml). The `target` job decides whether the tested tree needs proofs. It logs the PR merge candidate SHA and tree or the main push SHA and tree. A draft runs no proof. To repeat verification of a current target, use `gh run rerun <run id>` for the entire run. The gate needs every receipt from the same attempt. If the base or PR head moved, update the branch and run again on the new candidate. [Release gate](../../../docs/CONTRACT-RELEASE-GATE.md)
2. Read the build step first. It compiles the harnesses and verifies nothing. Its errors are public.
3. Read the last two lines of `Count the results` in each of the eight jobs. The job fails unless every count except `passed` and `caught` is zero. The `release-gate` summary records the verified totals and target.

   ```text
   proofs: passed N, failed N, timed out N, no result N
   mutations: caught N, missed N, timed out N, no result N
   ```

   - `passed`: every assertion held and every cover was satisfied.
   - `failed`: a check of a property failed.
   - `caught`: a deliberate mistake from [mutations.tsv](../../../.github/gacha-proofs/mutations.tsv) made each assertion on its row fail.
   - `missed`: Kani decided every check of the mutated program, and all of them held.
   - `no result`: Kani did not decide. The harness did not build, needed more than 13 GiB of memory, reached an unwind limit or an unsupported operation, or left a cover unsatisfied. A mutation that fails only at other assertions also counts here.

   After any failure the line says `failed at least 1` and `passed not shown`. The harnesses of a job can be read from the repository, so an exact count could name them. `missed` works in the same way.

### Find the proof that failed

A failed job saves one artifact for one day, named after its share and attempt. It holds the full log, encrypted for [log-certificate.pem](../../../.github/gacha-proofs/log-certificate.pem). Only the holder of the private key can read it, so ask the maintainer. Use OpenSSL 3 and a folder outside the checkout. List the artifacts, then handle them one at a time:

```sh
gh api repos/luster-finance/contracts/actions/runs/<run id>/artifacts --jq '.artifacts[] | [.id, .name] | @tsv'
gh run download <run id> --repo luster-finance/contracts --name <name> --dir <private folder>
openssl cms -decrypt -inform DER -in <private folder>/<name>.p7m -recip .github/gacha-proofs/log-certificate.pem -inkey <private key> -out <private folder>/<name>.raw \
  && tr -d '\0' < <private folder>/<name>.raw > <private folder>/<name>.log && grep -a '^RESULT' <private folder>/<name>.log
gh api -X DELETE repos/luster-finance/contracts/actions/artifacts/<id>
```

Delete an artifact only after the third command printed the `RESULT` lines of that same name, and pass only its ID. The log exists nowhere else. When `openssl` reports an error, discard its output, keep the artifact and download it again. A log that was changed does not decrypt. After the last one, run the first command again and check that it prints nothing.

Never print a name, a trace or a time from that log in a commit, issue, pull request or workflow. To repeat one harness, use a private Linux machine with Kani 0.69.0. Run `cargo +stable fetch --locked`, apply a patch from `.github/gacha-proofs/mutations/` when you want its mutation, and run `bash .github/gacha-proofs/verify-harness.sh <harness> [<assertions>]`. That script prints every detail, so a workflow must call it only through `check-proofs.sh`.

The certificate has the name `LUS-231 CI exploration` and ends on 2027-01-23. A log can still be encrypted and read after that day. To replace the key, create a new pair outside the checkout and commit only the certificate. This command gives the same name and length of 30 days:

```sh
openssl req -x509 -newkey rsa:3072 -nodes -days 30 -subj '/CN=LUS-231 CI exploration' -keyout <private key> -out .github/gacha-proofs/log-certificate.pem
```

### Compare the program binary

`same-gacha-binary` runs when proofs are required on a PR branch whose name ends in `-gacha-proofs`. It builds the exact PR base and merge candidate at the same path with `compare-sbf.sh`, with the default features and with `--no-default-features` for the recovery build. If the hashes differ, it builds the base again to check whether the base reproduces.

## Judge a failure

- A failed assertion: read the trace in the covered function. Check whether the callers can reach that state and whether a stub could return that input. If both can happen, treat it as a suspected program defect.
- An unsatisfied cover, counted as `no result`: the harness did not reach a case that it must check. Find the assumption or the program change that excludes the case.
- A missed mutation: the harness does not notice that mistake. Correct the harness or the row in `mutations.tsv`.
- A time limit, a memory limit, an unsupported operation or an unwinding assertion: the property is not proved. Say so in the table. Do not weaken the assertion. Record each new assumption or bound.

Do not put a suspected defect in a commit, issue, pull request or public log. Send the failing inputs and the code steps in a direct message to the maintainer or to the person who gave you the task. This repository has no private report form.

When you add a harness, add at least one mutation for it. Kani stops a path at its first failed assertion, so name a second assertion on a row only when some input passes the first one. One run is a proof or a mutation, and stops after 20 minutes. `check-proofs.sh` gives the harnesses with the most runs out first, each to the job with the fewest runs so far. It stops before the first proof when a job has fewer than three harnesses, because its counts could name the proof, or when its runs and the 60 minutes of setup could pass the 350 minutes of the job. Then change the list of shares in the workflow. At most four jobs run at the same time.

A job that passes keeps no times. To check that every run ends well before the limit, set `GACHA_PROOF_LIMIT` for `check-proofs.sh` to a shorter time than the `20m` in `verify-harness.sh`, on a branch that is not merged.

## Coverage

Source sync commit `1ca5f35728da1359dc3e8b68c92a8a8bcf0b3ffc`. This identifies the reviewed program source. Check the workflow on the exact commit for proof results.

| Property | Function and file | Harness | Bound and assumptions | Harm if broken |
| --- | --- | --- | --- | --- |
| Empty fixed inventory errors | `fixed_serial`, `selection.rs` | `proofs::selection::fixed_rejects_empty_mask` | Any 32-byte seed. | A sale could try to deliver from an empty pool. |
| A selected serial is in range and in stock | `fixed_serial`, `selection.rs` | `proofs::selection::fixed_selects_occupied_serial` | Any mask of the 100 serials and any rank from 0 through 127, read from the first word. A real rank is below the stock. Unwind 101. | A sale could attempt to deliver an unavailable asset. |
| Each rank below the stock has its own serial | `fixed_serial`, `selection.rs` | `proofs::selection::fixed_gives_rank_zero_to_the_first_serial`, `proofs::selection::fixed_passes_a_free_first_serial`, `proofs::selection::fixed_counts_an_occupied_first_serial` | Any mask of the 100 serials and any rank from 0 through 99, read from the first word. Each of the last two harnesses runs two draws and compares a stock with the same stock moved up by one serial. Unwind 101. | A sale could fail while the pool has stock. |
| The draw uses the sixteen words of two digests in turn and returns a serial in stock | `fixed_serial`, `selection.rs` | `proofs::selection::fixed_selection_reads_two_digests` | Any two digests, with stock only in serials 1 through 4. The second digest is read only with a stock of 3 and a first digest of zeros. Unwind 9. | A rejected word could end or misdirect the draw. |
| Empty weighted inventory errors | `weighted_position`, `selection.rs` | `proofs::selection::weighted_rejects_empty_inventory` | Any seed and weights. | A draw could start without a prize. |
| The draw succeeds exactly when a stocked tier has a positive weight, and it selects such a tier | `weighted_position` and `sample`, `selection.rs` | `proofs::selection::weighted_selects_eligible_tier` | Four full-width weights. Up to two digests for the tier and two for the position, four words each. Stock only in positions 0 through 3 of each tier. Unwind 6. | A buyer could receive an item from a tier with no odds or fail to receive an available prize. |
| A selected position is in range and in stock | `weighted_position`, `selection.rs` | `proofs::selection::weighted_selects_occupied_position` | Any 128-bit mask in the last tier and any result of `sample` below its limit. The other tiers are empty. Unwind 129. | A sale could attempt to deliver an unavailable prize. |
| Each rank below the stock has its own position | `weighted_position`, `selection.rs` | `proofs::selection::weighted_gives_rank_zero_to_the_first_position`, `proofs::selection::weighted_passes_a_free_first_position`, `proofs::selection::weighted_counts_an_occupied_first_position` | Any 128-bit mask in the last tier, any rank from 0 through 127 as the result of `sample` for the position, and any weights with a positive last weight. The same steps as for the serials. Unwind 129. | A draw could fail while the tier has stock. |
| Taking a serial in stock clears only its slot, lowers stock by one and raises `settled` by one without overflow | `Pool::take_serial`, `settlement.rs` | `proofs::selection::take_serial_updates_stock` | Any serial in stock from any 100-serial mask. `settled` equals 100 minus the stock. | The pool could sell a delivered asset again, or stop at the wrong queue entry. |
| The same update holds for the serial that the draw chooses | `Pool::take_serial`, `settlement.rs` | `proofs::selection::fixed_draw_updates_stock` | Any pool and any serial that the fixed selection rows allow. The harness does not run `fixed_serial`. | The draw could choose a serial that the stock update cannot take. |
| Insert succeeds exactly when the tier is below four, the position is below 128, the value is positive, the slot is free and the version can advance. A rejected prize changes nothing. | `Machine::insert`, `machine.rs` | `proofs::inventory::insert_accepts_only_valid_prizes` | All arguments, masks and versions. Each tier has at most 128 in stock and a total of at most 128 times the largest `u64`. Stock need not match the mask. | A second prize could take an occupied slot, so stock would no longer match the slots. |
| Insert adds one prize to one tier and advances the version, or errors at the maximum version | `Machine::insert`, `machine.rs` | `proofs::inventory::insert_adds_one_prize` | Any valid prize, a free slot and any version. That tier has at most 127 in stock and a total of at most 127 times the largest `u64`. Anything in the other tiers. | Stock, prices and quote versions could disagree with the prizes the pool holds. |
| Insert keeps stock equal to the number of occupied slots, and the total within the range of that many prizes | `Machine::insert`, `machine.rs` | `proofs::inventory::insert_keeps_stock_equal_to_slots` | As above, with both relations true before the insert. | The program could sell more or fewer prizes than the slots hold. |
| Removal takes away exactly that prize and advances the version, or errors at the maximum version | `Machine::remove`, `machine.rs` | `proofs::inventory::remove_takes_one_prize` | Any state that the insert row accepts, with the prize added. `Prize` has the same tier, position and declared value as at insert. | Stock, prices and quote versions could disagree with the prizes the pool holds. |
| Removal from a free slot errors and changes nothing | `Machine::remove`, `machine.rs` | `proofs::inventory::remove_rejects_a_free_slot` | Any state that the insert row accepts. | A prize could leave the stock twice. |
| Policy accepts only positive weights, buyback at most 10,000 bps and timeouts from 10 through 256 slots | `Policy::validate`, `machine.rs` | `proofs::validate_policy` | All values of all policy fields. | The program could accept odds or terms outside the contract. |
| Version increments once or errors at the maximum | `Machine::advance`, `machine.rs` | `proofs::inventory::advance_version` | All `u64` versions. | Old quotes could remain valid or a valid version could be skipped. |
| Buyback amount times 10,000 is at most value times basis points, and the difference is below 10,000 | `Machine::record_win`, `settlement.rs` | `proofs::inventory::record_win_amount_at_a_lower_rate`, `proofs::inventory::record_win_amount_at_a_higher_rate` | One registered prize with any positive `u64` value, 0 through 8,191 bps in the first harness and 8,192 through 10,000 bps in the second, and any slot whose buyback deadline fits in `u64`. The harness sets the state after the insert itself. | A buyer could receive the wrong offer. |
| Buyback deadline is 216,000 slots after the draw or reports overflow | `Machine::record_win`, `settlement.rs` | `proofs::inventory::record_win_deadline` | The same prize, values and bps, and any `u64` slot. | A buyer could get the wrong window to accept the offer. |
| Ticket deadline equals admission slot plus timeout or reports overflow | `request`, `ecvrf.rs` | `proofs::admission::ticket_deadline_arithmetic` | Admitted fixed or weighted pool, any `u64` clock slot, fixed timeout of 96 slots or a policy timeout from 10 through 256. Observe the ticket at the snapshot call before quote validation. Unwind 33, enough to compare a 32-byte key. | Settlement and refund could open or close at the wrong slot. |
| SOL of a claim goes only to the wallet fixed for the outcome: the buyer after a refund, the proceeds wallet otherwise. Exactly the price moves, and no other balance changes. | `claim`, `tickets.rs` | `proofs::payment::claim_pays_sol_to_the_recorded_recipient` | Any state, `claimed` flag, price, buyer, proceeds wallet, balances and passed recipient. No token accounts. The two balances fit in a `u64` together. Unwind 33. | A payment could go to another wallet. |
| Tokens of a claim leave only the escrow account of the ticket and go only to the token account of that wallet. The whole escrow moves, and its rent returns to the buyer. | `claim`, `tickets.rs` | `proofs::payment::claim_pays_an_spl_refund_to_the_buyer`, `proofs::payment::claim_pays_a_token_2022_refund_to_the_buyer`, `proofs::payment::claim_pays_an_spl_sale_to_the_proceeds_wallet`, `proofs::payment::claim_pays_a_token_2022_sale_to_the_proceeds_wallet`, `proofs::payment::claim_rejects_a_missing_mint_or_escrow`, `proofs::payment::claim_rejects_a_missing_recipient_account_or_program` | As above, with any mint, any addresses and amounts of the token accounts, and any wallet as the owner of the account of the recipient. The ticket is always the owner of the escrow account. The called token program and the program that owns the mint and each token account are SPL Token or Token-2022, each on its own. Any of the four accounts can be left out. The six harnesses [split these inputs](#how-the-token-claim-is-split) and run the same checks. See [the token stubs](#how-the-payment-rows-work). Unwind 33. | A payment could go to another wallet. |
| A ticket that was paid cannot be claimed again | `claim`, `tickets.rs` | `proofs::payment::claim_rejects_a_repeat` | Any SOL ticket whose first claim succeeds, then a second claim with any recipient. The two rows above cover the flag for every ticket. Unwind 33. | One purchase could be paid out twice. |
| A settlement is open exactly before the deadline and a refund exactly from it, for a pending ticket without a settlement. No slot allows both. | `settle` and `refund`, `ecvrf.rs` | `proofs::payment::the_deadline_separates_settlement_and_refund` | Both handlers with the same ticket. Any state, deadline, slot and record, on either pool with the ticket at its head. The fixed pool has no earlier purchase, and the machine is not paused and holds one prize. `settle` stops at the slot hash, right after this check. Unwind 33. | A buyer could get both the prize and the money, or neither. |
| A refunded ticket cannot be refunded again | `refund`, `ecvrf.rs` | `proofs::payment::a_fixed_refund_rejects_a_repeat`, `proofs::payment::a_weighted_refund_rejects_a_repeat` | Any ticket whose first refund succeeds, put back in the pool, at any later or earlier slot. The fixed pool has no earlier purchase, and the machine is not paused and holds one prize. Unwind 33. | The history of one purchase could show two refunds. |
| A settlement that succeeds marks the ticket won, writes the record and keeps the payment terms. A refund then fails at any slot. | `settle` and `refund`, `ecvrf.rs`, and `Machine::record_win`, `settlement.rs` | `proofs::payment::a_fixed_settlement_ends_the_purchase`, `proofs::payment::a_weighted_settlement_ends_the_purchase` | Any ticket and slot, and any stock and serial of the fixed pool. The fixed pool has no earlier purchase, and the machine is not paused and holds one prize. The proof, hashes, addresses and Core transfer are replaced with a success. The ticket is back in the pool before the refund. Unwind 33 for the fixed pool, and 65 for the machine to compare its 64 bytes of stock masks. | A buyer could get both the prize and the money. |
| A record closes exactly when the ticket was paid out, its record matches the outcome, more than 256 slots have passed since the deadline, no buyback offer is open, and the request ID has expired or expires more than 3,153,600,000 seconds ahead. No purchase can use that ID for at least about 100 years. | `close`, `close_ticket.rs` | `proofs::payment::a_record_closes_only_when_every_condition_holds` | Any state, flag, record, deadline, buyback terms, request ID, slot and time. The event call is replaced with a success. Unwind 33. | The evidence or the claim of an open purchase could be deleted. |

The selection stubs return any 32 bytes on each hash call, except where a row says that the first word gives the rank. A draw that needs more digests than the bound is not checked. The weighted stub starts a new count at each hash of three parts, which is the first hash of the tier or the position. These checks cover selection safety within the bound. Fairness, distribution, hash correctness, and termination are outside the scope.

### How the selection rows fit together

No harness runs a draw with every mask, every word and the real count together. The rows cover those parts one at a time. The steps below come from reading the code, and Kani does not check them. Read them again when `selection.rs` changes.

- `fixed_serial` returns from one expression, the search for rank `word % stock`. The word loop and the round loop use the mask only through its count and that search. So the rows that read a rank from the first word apply to each of the sixteen words. Their harnesses replace `u128::count_ones` with 128, which makes `fixed_serial` accept any first word.
- Only the count decides which words are rejected. `fixed_selection_reads_two_digests` runs that loop for a stock of 1 through 4. A stock of 1, 2 or 4 rejects no word, and a stock of 3 rejects only the word 0. So the only retry that Kani checks is a stock of 3 with a first digest of eight zero words. A stock of 100 rejects the words 0 through 95. For the other stocks up to 100, the retry is checked only by reading the code: a rejected word leaves nothing behind except the next round number, and an accepted word gives a rank below the stock.
- The rank rows prove single steps, and induction on the highest occupied slot joins them. Any stock comes from an empty one by repeating one step: move every slot up by one, then leave the first slot free or fill it. A free first slot keeps every rank. A filled one takes rank 0 and raises the other ranks by one. So each rank below the stock selects the slot with that many occupied slots below it. A remainder of the stock is below the stock, so a draw that accepts a word always finds a serial or a position.
- `weighted_position` uses a mask to choose the tier only through whether it is empty, and the search uses only the mask of the chosen tier. So the tier row applies to masks with any positions, and the position rows apply to each tier.
- `weighted_selects_eligible_tier` runs the real `sample` for every total of four weights. The position rows replace `sample` with a value below its limit. The limit of a position is at most 128, so the same remainder applies.

The fixed pool harnesses assume that `settled` plus the stock is 100. `initialize` creates the pool with both at zero. `seed` sets the full mask only at serial 100, and a later `seed` call fails because no serial 101 exists. `take_serial` is the only other write of either field, and the proof shows that it keeps the sum. `ecvrf::settle` requires the mask that `fixed_serial` reads to equal the current mask of the pool.

The inventory rows cover any sequence of inserts and removals. An empty machine has stock equal to its slots, an insert keeps that relation, and a removal restores the state that the other prizes give. Each row allows every state that these steps can leave, and more. The harnesses represent the other prizes of the tier by their sum. A change to one tier leaves the other tiers as they were. `registry::register` and `tickets::buyback` use the same tier, position and value for `insert` and the program-owned `Prize` account. `RemovePrize` checks its pool and `tickets::deliver` checks the chosen tier, position and Core asset. The program relies on transaction rollback for an error after an in-memory write.

The three buyback harnesses together cover every positive value, every rate from 0 through 10,000 bps and every slot. They share two limits:

- They start from the state that `insert` leaves in an empty machine, without calling `insert`. `insert_adds_one_prize` proves that `insert` makes that state. If `insert` starts to write another field, add the field to `machine_with_one_prize`.
- No assertion compares the amount with the value. The limit follows from the checked property: amount times 10,000 is at most value times bps, which is at most value times 10,000. This step relies on `Policy::validate` keeping the rate at or below 10,000 bps.

The two harnesses for the amount use the Kissat solver that comes with Kani, because it suits the comparison of two products better than the default one. The choice of solver changes no property, input or assumption.

The admission harness supplies typed accounts and a symbolic clock. Anchor account constraints, authenticated quotes, CPI and deposit transfers remain covered by their own checks.

### How the payment rows work

The harnesses in `payment.rs` call the handlers themselves. They build the accounts that Anchor passes to a handler, with free values in every field that decides a payment. These limits apply:

- The constraints of the account structs did not run. A row assumes what they check, such as `has_one = buyer`, the seeds, the owner program and `close = buyer`. So Kani does not check that the rent of a closed record goes to the buyer.
- A second call uses the accounts in memory after the first one. Kani does not check that Anchor writes them back, or that the runtime undoes every change when a handler returns an error.
- The token stubs change the balances of the accounts that `claim` passes, as the token program would. They accept every authority, mint and decimals. The token program can only reject more, because a purchase accepts only a mint of 82 bytes, which has no extensions such as a transfer fee. A combination of the three keys replaces the associated token address, so the row does not check that the real address is unique.
- The two settlement rows check what `settle` writes after a success. They do not check the proof, the hashes, the chosen prize or the Core transfer. The weighted row starts with empty prize data, because `close` shrinks it in the memory layout of the runtime.
- `settle` moves no payment. The payment leaves the ticket only in `claim`. The amounts of `buyback` and `withdraw_treasury` are outside these rows.
- The rows for the deadline and for the claim join through the state: only a refund writes `Refunded`, and `claim` pays the buyer only in that state. `buyback` writes `BoughtBack` after `Won`, and both pay the proceeds wallet. This step comes from reading the code.

### Error text

The harnesses in `payment.rs` and the two for the buyback amount replace the name and the message of an `InventoryError` with an empty text. The harnesses for a token claim do the same with the text of a public key, which Anchor puts into the message for a wrong owner. Anchor compares two errors only by their number, and no assertion reads the text. The number, every check of the program and every input stay as they are. So these harnesses do not check what an error says, or that building its text cannot fail.

### How the token claim is split

Six harnesses call `check_token_claim` with the same assertions. Each fixes some of its inputs, which keeps its model small. Together they cover every input that the [row of the token claim](#coverage) allows, where the ticket always owns the escrow account:

| All four token accounts passed | Ticket state | Called token program | Harness |
| --- | --- | --- | --- |
| Yes | `Refunded` | SPL Token | `claim_pays_an_spl_refund_to_the_buyer` |
| Yes | `Refunded` | Token-2022 | `claim_pays_a_token_2022_refund_to_the_buyer` |
| Yes | `Pending`, `Won` or `BoughtBack` | SPL Token | `claim_pays_an_spl_sale_to_the_proceeds_wallet` |
| Yes | `Pending`, `Won` or `BoughtBack` | Token-2022 | `claim_pays_a_token_2022_sale_to_the_proceeds_wallet` |
| No, the mint or the escrow is the first missing one | Any | Either | `claim_rejects_a_missing_mint_or_escrow` |
| No, the account of the recipient or the program is the first missing one | Any | Either | `claim_rejects_a_missing_recipient_account_or_program` |

Every other input that the row allows stays free in each harness, also a SOL ticket that comes with token accounts. `claim_pays_sol_to_the_recorded_recipient` covers a SOL ticket without any. When `TicketState`, the token programs or the token accounts of `ClaimPayment` change, check that these cases still cover every input that the row allows.

When a covered function or assumption changes, update the table and the patch that breaks its property. Move the source sync commit after checking the new program source against the harness and seeing the original and patched runs.
