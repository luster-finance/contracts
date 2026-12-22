mod ecvrf;
mod machine;
mod rpc;
mod settlement;
mod setup;

use rpc::Localnet;

#[test]
#[ignore = "requires its own validator and indexer from scripts/test-validator.sh"]
fn ecvrf_purchases_proof_delivery_and_refunds() {
    let net = Localnet::from_env();
    ecvrf::run(&net);
    machine::run(&net);
    println!("E2E PASS ecvrf_purchases_proof_delivery_and_refunds: fixed and weighted standalone and collection awards, purchase and settlement contention, invalid quote, proof and payout, native and SPL principal refunds, machine management, buyback, withdrawal and indexer replay");
}
