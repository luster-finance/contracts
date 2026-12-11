mod magic;
mod orao;
mod orao_machine;
mod rpc;
mod settlement;
mod setup;

use rpc::Localnet;

#[test]
fn magicblock_purchases_outage_recovery_and_buyback() {
    magic::run(&Localnet::from_env());
}

#[test]
fn orao_upgrade_and_fifo_transactions() {
    orao::run(&Localnet::from_env());
}
