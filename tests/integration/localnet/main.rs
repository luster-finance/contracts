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

#[test]
#[ignore = "requires the old Gacha and a dedicated local validator"]
fn ecvrf_upgrade_and_recovery() {
    ecvrf::upgrade_rehearsal(&Localnet::from_env());
    println!("E2E PASS ecvrf_upgrade_and_recovery: recovered buffer, normal and recovery upgrade, pending purchases and proof restoration");
}

#[test]
#[ignore = "requires the recovery Gacha and its own validator from scripts/test-validator.sh"]
fn ecvrf_recovery_build() {
    ecvrf::recovery_build(&Localnet::from_env());
    println!("E2E PASS ecvrf_recovery_build: purchase, delivery and claim, absent close instruction, purchase ID and expiry rules");
}
