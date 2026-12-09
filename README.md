# contracts
Solana program for Luster's free whole-coin draw. A signing wallet draws one of 32 fictional serial numbers. The shared inventory permanently records the recipient and order of every allocation.

[Web integration and binary layout](client/GACHA.md) · [Cluster addresses and verified transactions](client/clusters.json)

## Run locally

Install Agave 4.4.2, Rust, Bun and just. Run `just check` to build the sBPF v3 program, start an isolated local validator, and exercise assignment, exhaustion and stale requests. The validator uses loopback ports 18899–18901. Set `DEMO_LOCAL_PORT` to choose a different range of three ports.

## Run one public demo draw

Use a dedicated test key and either `testnet` or `devnet`. From the repository root, run `bun install --frozen-lockfile` and `just draw devnet /absolute/path/to/test-payer.json`. The script checks the genesis hash and executable account, initializes an empty deployment once and prints the confirmed signature and assigned serial. Running it again explicitly requests another draw.

Operators deploy the artifact from `just build` with a dedicated program key that matches the selected cluster configuration:

```sh
solana -u testnet -k "$DEMO_PAYER" program deploy target/deploy/luster_gacha.so \
  --program-id "$DEMO_PROGRAM_KEY" --upgrade-authority "$DEMO_PAYER" --buffer "$DEMO_BUFFER" --use-rpc
```

`DEMO_BUFFER` is a separate test key generated before deployment so an interrupted upload can be resumed. The demo charges no draw price. Test SOL covers network fees and account rent. Public cluster resets can invalidate old examples.
