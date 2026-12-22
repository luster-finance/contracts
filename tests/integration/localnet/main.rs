mod ecvrf;
mod magic;
mod orao;
mod orao_machine;
mod rpc;
mod settlement;
mod setup;

use rpc::Localnet;

#[test]
#[ignore = "requires its own validator, oracle and indexer from scripts/test-validator.sh"]
fn magicblock_purchases_outage_recovery_and_buyback() {
    magic::run(&Localnet::from_env());
}

#[test]
#[ignore = "requires its own validator and indexer from scripts/test-validator.sh"]
fn orao_upgrade_and_fifo_transactions() {
    orao::run(&Localnet::from_env());
}

#[test]
#[ignore = "requires its own validator and indexer from scripts/test-validator.sh"]
fn ecvrf_purchases_proof_delivery_and_refunds() {
    ecvrf::run(&Localnet::from_env());
}
