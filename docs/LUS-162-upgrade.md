# LUS-162 Gacha upgrade rehearsal

The release requires both LUS-162 pull requests and the local validator rehearsal. Production-facing commands below require a separate rollout decision. The rehearsal uses loopback, a new ledger and throwaway signers under Agave 4.4.2.

## Rehearse locally

1. In a separate checkout of the source commit recorded in the [deployment record](LUS-97-devnet-deployment.md), run `just --no-dotenv build`. Preserve the 555,576-byte Gacha build for the starting program.
2. In the LUS-162 checkout, run `just --no-dotenv test-gacha-upgrade /path/to/previous/gacha.so`. The recipe builds both release artifacts and runs the upgrade and immediate recovery on one validator. Preserve stdout as evidence. It records binary hashes and sizes, transaction signatures, balance changes, fees, rent, spill and phase durations.
3. Compare the baseline and current `target/deploy/payments.so` with `cmp`. `just verify` checks the generated IDLs against the checked-in IDLs and drivers. To isolate the ABI diff, run `bun test tests/unit/gacha-abi.test.ts`.

The rehearsal measures purchase intake stop, expiry wait, program upgrade, test purchase, refund, closure and resumption. Intake stop is represented by stopping quote issuance in the rehearsal. Deployment timing for Web and the settlement worker is measured separately. The remaining-stock estimate of 91 prizes already includes the winning test purchase.

## Stage, upgrade and recover

Build and hash both `target/deploy/gacha.so` and `target/deploy/gacha-recovery.so` before staging. Obtain the prior hash from the approved deployment evidence and record cumulative spend in lamports. The first upgrade includes its write-buffer rent and fees in the peak. The recovery calculation starts from the amount still committed after the first upgrade and includes the temporary test-purchase reserve. Both peaks must fit the 3,300,000,000-lamport limit.

With the approved authority in `DEMO_PAYER` and a dedicated buffer keypair file in `GACHA_BUFFER`, stage the normal ELF before stopping new purchases.

```sh
bun scripts/deploy-gacha.ts write-upgrade-buffer "$new_sha" "$prior_sha" "$spent" normal "$recovery_sha"
```

Confirm the staged bytes and buffer authority. After intake stops, allow outstanding quotes to expire and confirm there are no pending purchases. Apply the staged upgrade and verify finalized program bytes, slot and spill.

```sh
bun scripts/deploy-gacha.ts upgrade "$new_sha" "$prior_sha" "$spent" normal "$recovery_sha"
bun scripts/deploy-gacha.ts verify "$new_sha"
```

For an aborted write or unsuccessful upgrade, recover the buffer to the approved authority with the same command arguments used to stage it. After recovery, record the buffer closure and fees before recalculating cumulative spend.

```sh
bun scripts/deploy-gacha.ts recover-upgrade-buffer "$new_sha" "$prior_sha" "$spent" normal "$recovery_sha"
```

To stop ticket closure while preserving admission and settlement, use a fresh buffer and stage the recovery ELF with the implemented release's hash as its prior hash. Use the updated cumulative spend. After applying it, verify the recovered program bytes and that open purchases can settle or refund. Stop automatic closure in the worker before resuming purchases.

```sh
bun scripts/deploy-gacha.ts write-upgrade-buffer "$recovery_sha" "$new_sha" "$spent_after_upgrade" recovery
bun scripts/deploy-gacha.ts upgrade "$recovery_sha" "$new_sha" "$spent_after_upgrade" recovery
```

After confirming a win, a refund and both accounts' removal, count finalized closes starting at the recorded deployment slot. Use an archival RPC supplied through `GACHA_READ_RPC`. An incomplete count exits with status 2.

```sh
bun scripts/count-ecvrf-closures.ts "$upgrade_slot"
```
