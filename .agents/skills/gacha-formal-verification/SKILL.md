---
name: gacha-formal-verification
description: Maintain the Gacha Kani proofs when changing selection, machine inventory, policy validation, or ticket and buyback arithmetic.
---

# Gacha formal verification

Use the [coverage table](#coverage) when a diff changes a listed function, its input guarantees, or the Gacha build. Start with `git diff <base>...HEAD -- programs/gacha programs/payments Cargo.toml Cargo.lock .github/gacha-proofs`. Keep proof code under the `cfg(kani)` module at the end of `programs/gacha/src/lib.rs`. Keep existing source line numbers where possible. Anchor includes error locations in the program binary.

## Run and read the checks

Kani runs only on GitHub Actions. A result holds only for the commit of its run. This repository and its Actions logs are public, so the public log has only the number of each result.

1. Start the [Gacha proofs workflow](../../../.github/workflows/gacha-proofs.yml). Its `on:` block names the events, branches and paths that start it, so push a commit that matches them. Use `gh run rerun <run id>` to repeat a run.
2. Read the build step first. It compiles the harnesses and verifies nothing. Its errors are public.
3. Read the last two lines of `Count the results` in each of the four jobs. The job fails unless every count except `passed` and `caught` is zero.

   ```text
   proofs: passed N, failed N, timed out N, no result N
   mutations: caught N, missed N, timed out N, no result N
   ```

   `passed` means that every assertion held and every cover was satisfied. `caught` means that a deliberate mistake from [mutations.tsv](../../../.github/gacha-proofs/mutations.tsv) made each assertion on its row fail. `no result` means that Kani did not build or finish the harness. That includes a harness that needs more than 13 GiB of memory.

   After any failure the line says `failed at least 1` and `passed not shown`. The harnesses of a job can be read from the repository, so an exact count could name them. `missed` works in the same way.

### Find the proof that failed

A failed job saves one artifact for one day, named after its share and attempt. It holds the full log, encrypted for [log-certificate.pem](../../../.github/gacha-proofs/log-certificate.pem). Only the holder of the private key can read it, so ask the maintainer. Use OpenSSL 3 and a folder outside the checkout.

```sh
gh run download <run id> --repo luster-finance/contracts --dir <private folder>
gh api repos/luster-finance/contracts/actions/runs/<run id>/artifacts --jq '.artifacts[].id'
gh api -X DELETE repos/luster-finance/contracts/actions/artifacts/<artifact id>
openssl cms -decrypt -inform DER -in <file>.p7m -recip .github/gacha-proofs/log-certificate.pem -inkey <private key> | tr -d '\0' > <private folder>/share.log
grep -a '^RESULT' <private folder>/share.log
```

Delete every artifact of the run as soon as it is on your disk, then run the second command again and check that it prints nothing. A log that was changed does not decrypt. Discard the output when `openssl` reports an error.

Never print a name, a trace or a time from that log in a commit, issue, pull request or workflow. To repeat one harness, use a private Linux machine with Kani 0.69.0. Run `cargo +stable fetch --locked`, apply a patch from `.github/gacha-proofs/mutations/` when you want its mutation, and run `bash .github/gacha-proofs/verify-harness.sh <harness> [<assertions>]`. That script prints every detail, so a workflow must call it only through `check-proofs.sh`.

To replace the key, create a new pair outside the checkout and commit only the certificate:

```sh
openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj /CN=gacha-proofs -keyout <private key> -out .github/gacha-proofs/log-certificate.pem
```

### Compare the program binary

`same-gacha-binary` runs on a branch whose name ends in `-gacha-proofs`. It builds the base and the head at the same path with `compare-sbf.sh`, with the default features and with `--no-default-features` for the recovery build. If the hashes differ, it builds the base again to check whether the base reproduces.

## Judge a failure

- A failed assertion: read the trace in the covered function. Check whether the callers can reach that state and whether a stub could return that input. If both can happen, treat it as a suspected program defect.
- An unsatisfied cover: the harness did not reach a case that it must check. Find the assumption or the program change that excludes the case.
- A missed mutation: the harness does not notice that mistake. Correct the harness or the row in `mutations.tsv`.
- A time limit, a memory limit, an unsupported operation or an unwinding assertion: the property is not proved. Say so in the table. Do not weaken the assertion. Record each new assumption or bound.

Do not put a suspected defect in a commit, issue, pull request or public log. Send the failing inputs and the code steps in a direct message to the maintainer or to the person who gave you the task. This repository has no private report form.

When you add a harness, add at least one mutation for it. Kani stops a path at its first failed assertion, so name a second assertion on a row only when some input passes the first one. Each job runs every fourth harness in the order of `mutations.tsv`. Keep at least three harnesses in each job, because the counts of a smaller job can name the proof.

## Coverage

Source sync commit `1ca5f35728da1359dc3e8b68c92a8a8bcf0b3ffc`. This identifies the reviewed program source. Check the workflow on the exact commit for proof results.

| Property | Function and file | Harness | Bound and assumptions | Harm if broken |
| --- | --- | --- | --- | --- |
| Empty fixed inventory errors and selected serials are in stock | `fixed_serial`, `selection.rs` | `proofs::selection::fixed_rejects_empty_mask`, `proofs::selection::fixed_selects_occupied_serial` | A 32-byte seed and a mask from the 100 serials a fixed pool can hold. Up to two digests for the draw, eight words each, and unwind 129. | A sale could fail or attempt to deliver an unavailable asset. |
| Empty weighted inventory errors and selected prizes are in stock with positive tier weight | `weighted_position`, `selection.rs` | `proofs::selection::weighted_rejects_empty_inventory`, `proofs::selection::weighted_selects_eligible_prize` | Four full-width weights and four 128-bit masks. Up to two digests for the tier and two for the position, four words each, and unwind 129. | A buyer could receive an item from a tier with no odds or fail to receive an available prize. |
| Taking a serial in stock clears only its slot, lowers stock by one and raises `settled` by one without overflow | `Pool::take_serial`, `settlement.rs` | `proofs::selection::take_serial_updates_stock` | Any serial in stock from any 100-serial mask. `settled` equals 100 minus the stock. | The pool could sell a delivered asset again, or stop at the wrong queue entry. |
| The same update holds for the serial that the draw chooses | `fixed_serial`, `selection.rs`, then `Pool::take_serial`, `settlement.rs` | `proofs::selection::fixed_draw_updates_stock` | The bounds of both rows above. It checks draws that return a serial. | The draw could choose a serial that the stock update cannot take. |
| Insert succeeds exactly when the tier is below four, the position is below 128, the value is positive, the slot is free and the version can advance. A rejected prize changes nothing. | `Machine::insert`, `machine.rs` | `proofs::inventory::insert_accepts_only_valid_prizes` | All arguments, masks and versions. Each tier has at most 128 in stock and a total of at most 128 times the largest `u64`. Stock need not match the mask. | A second prize could take an occupied slot, so stock would no longer match the slots. |
| Insert adds one prize, and removal restores inventory, advances the version and rejects a second removal | `Machine::insert` and `Machine::remove`, `machine.rs` | `proofs::inventory::inventory_round_trip` | One insert and two removals. Each tier starts with remaining stock equal to the number of occupied slots, and its total is the sum of positive `u64` prize values. The harness represents the other prizes by their sum. `Prize` has tier below four, position below 128 and the same declared value as at insert. The proof checks version overflow separately and applies the inventory postconditions to successful operations. | Stock, prices and quote versions could disagree with the prizes the pool holds. |
| Policy accepts only positive weights, buyback at most 10,000 bps and timeouts from 10 through 256 slots | `Policy::validate`, `machine.rs` | `proofs::validate_policy` | All values of all policy fields. | The program could accept odds or terms outside the contract. |
| Version increments once or errors at the maximum | `Machine::advance`, `machine.rs` | `proofs::inventory::advance_version` | All `u64` versions. | Old quotes could remain valid or a valid version could be skipped. |
| Buyback amount times 10,000 is at most value times basis points, and the difference is below 10,000 | `Machine::record_win`, `settlement.rs` | `proofs::inventory::record_win_amount` | One registered prize with any positive `u64` value, 0 through 10,000 bps, and any slot whose buyback deadline fits in `u64`. The harness sets the state after the insert itself. | A buyer could receive the wrong offer. |
| Buyback deadline is 216,000 slots after the draw or reports overflow | `Machine::record_win`, `settlement.rs` | `proofs::inventory::record_win_deadline` | The same prize, values and bps, and any `u64` slot. | A buyer could get the wrong window to accept the offer. |
| Ticket deadline equals admission slot plus timeout or reports overflow | `request`, `ecvrf.rs` | `proofs::admission::ticket_deadline_arithmetic` | Admitted fixed or weighted pool, any `u64` clock slot, fixed timeout of 96 slots or a policy timeout from 10 through 256. Observe the ticket at the snapshot call before quote validation. Unwind 33, enough to compare a 32-byte key. | Settlement and refund could open or close at the wrong slot. |

The selection stubs return any 32 bytes on each hash call. A draw that needs more digests than the bound is not checked. The weighted stub starts a new count at each hash of three parts, which is the first hash of the tier or the position. These checks cover selection safety within the bound. Fairness, distribution, hash correctness, and termination are outside the scope.

The fixed pool harnesses assume that `settled` plus the stock is 100. `initialize` creates the pool with both at zero. `seed` sets the full mask only at serial 100, and a later `seed` call fails because no serial 101 exists. `take_serial` is the only other write of either field, and the proof shows that it keeps the sum. `ecvrf::settle` requires the mask that `fixed_serial` reads to equal the current mask of the pool.

The inventory proof starts from empty state or any state that satisfies the invariant. Insert adds its exact value to the sum. For a valid removal, count the other prizes as the starting inventory and pass the removed prize's recorded value as the inserted value. `registry::register` and `tickets::buyback` use the same tier, position and value for `insert` and the program-owned `Prize` account. `RemovePrize` checks its pool and `tickets::deliver` checks the chosen tier, position and Core asset. The program relies on transaction rollback for an error after an in-memory write.

The two buyback harnesses together cover every positive value, every rate from 0 through 10,000 bps and every slot. They share two limits:

- They start from the state that `insert` leaves in an empty machine, without calling `insert`. `inventory_round_trip` proves that `insert` makes that state. If `insert` starts to write another field, add the field to `machine_with_one_prize`.
- No assertion compares the amount with the value. The limit follows from the checked property: amount times 10,000 is at most value times bps, which is at most value times 10,000. This step relies on `Policy::validate` keeping the rate at or below 10,000 bps.

The admission harness supplies typed accounts and a symbolic clock. Anchor account constraints, authenticated quotes, CPI, payment, refunds and deposit transfers remain covered by their own checks.

When a covered function or assumption changes, update the table and the patch that breaks its property. Move the source sync commit after checking the new program source against the harness and seeing the original and patched runs.
