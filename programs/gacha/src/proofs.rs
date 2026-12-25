use crate::machine::Policy;

mod admission;
mod inventory;
mod payment;
mod selection;

#[kani::proof]
fn validate_policy() {
    let policy = Policy {
        weights: kani::any(),
        buyback_bps: kani::any(),
        timeout_slots: kani::any(),
    };
    let accepted = policy.validate().is_ok();
    let in_range = !policy.weights.contains(&0)
        && policy.buyback_bps <= 10_000
        && policy.timeout_slots >= 10
        && policy.timeout_slots <= 256;

    kani::assert(accepted == in_range, "policy validation matches its bounds");
    kani::cover!(accepted && policy.timeout_slots == 10, "minimum timeout");
    kani::cover!(accepted && policy.timeout_slots == 256, "maximum timeout");
    kani::cover!(
        accepted && policy.buyback_bps == 10_000,
        "maximum buyback rate"
    );
    kani::cover!(!accepted && policy.weights.contains(&0), "zero tier weight");
    kani::cover!(!accepted && policy.timeout_slots == 9, "timeout too short");
    kani::cover!(!accepted && policy.timeout_slots == 257, "timeout too long");
    kani::cover!(
        !accepted && policy.buyback_bps == 10_001,
        "buyback rate too high"
    );
}
