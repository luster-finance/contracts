use crate::machine::{Machine, Policy, Prize, Ticket, TicketState, POSITIONS, TIERS};
use crate::InventoryError;
use anchor_lang::prelude::Pubkey;

pub(super) fn empty_machine(policy: Policy, version: u64) -> Machine {
    Machine {
        pool_id: 0,
        bump: 0,
        admin: Pubkey::default(),
        quote_signer: Pubkey::default(),
        treasury: Pubkey::default(),
        currency_mint: Pubkey::default(),
        decimals: 0,
        price: 0,
        policy,
        paused: false,
        version,
        pending: None,
        available: [0; TIERS],
        remaining: [0; TIERS],
        total_value: [0; TIERS],
    }
}

fn policy(buyback_bps: u16) -> Policy {
    Policy {
        weights: [1; TIERS],
        buyback_bps,
        timeout_slots: 10,
    }
}

fn prize(tier: u8, position: u8, declared_value: u64) -> Prize {
    Prize {
        pool: Pubkey::default(),
        asset: Pubkey::default(),
        tier,
        position,
        declared_value,
        rent_payer: Pubkey::default(),
    }
}

fn check_inventory_bounds(machine: &Machine) {
    for (i, mask) in machine.available.into_iter().enumerate() {
        let count = mask.count_ones();
        let value = machine.total_value[i];
        kani::assert(
            u32::from(machine.remaining[i]) == count,
            "stock matches occupied slots",
        );
        kani::assert(
            value >= u128::from(count) && value <= u128::from(count) * u128::from(u64::MAX),
            "total is within the range of the occupied prizes",
        );
    }
}

#[kani::proof]
fn advance_version() {
    let old: u64 = kani::any();
    let mut machine = empty_machine(policy(0), old);
    let result = machine.advance();
    let next = u128::from(old) + 1;

    if next <= u128::from(u64::MAX) {
        kani::assert(result.is_ok(), "advance accepts representable version");
        kani::assert(
            u128::from(machine.version) == next,
            "advance increments version",
        );
    } else {
        kani::assert(
            result == Err(InventoryError::Overflow.into()),
            "advance rejects overflowing version",
        );
        kani::assert(
            machine.version == old,
            "overflow leaves the version unchanged",
        );
    }
    kani::cover!(
        old == u64::MAX - 1 && result.is_ok(),
        "last version increment"
    );
    kani::cover!(old == u64::MAX && result.is_err(), "version overflow");
}

// These bounds hold for every state that `check_inventory_bounds` accepts, and for more states.
#[kani::proof]
fn insert_accepts_only_valid_prizes() {
    let tier: u8 = kani::any();
    let position: u8 = kani::any();
    let value: u64 = kani::any();
    let version: u64 = kani::any();
    let available: [u128; TIERS] = kani::any();
    let remaining: [u16; TIERS] = kani::any();
    let total_value: [u128; TIERS] = kani::any();
    let slots = u16::from(POSITIONS);
    let largest_total = u128::from(slots) * u128::from(u64::MAX);
    kani::assume(remaining.iter().all(|count| *count <= slots));
    kani::assume(total_value.iter().all(|total| *total <= largest_total));
    let mut machine = empty_machine(policy(0), version);
    machine.available = available;
    machine.remaining = remaining;
    machine.total_value = total_value;

    let in_range = usize::from(tier) < TIERS && position < POSITIONS;
    let occupied = in_range && (available[usize::from(tier)] >> position) & 1 == 1;
    let valid = in_range && value > 0 && !occupied;
    let result = machine.insert(tier, position, value);
    kani::assert(
        result.is_ok() == (valid && version < u64::MAX),
        "insert accepts exactly a positive value in a free slot",
    );
    if !valid {
        kani::assert(
            result == Err(InventoryError::InvalidPrize.into()),
            "insert rejects an invalid prize",
        );
        kani::assert(
            machine.available == available
                && machine.remaining == remaining
                && machine.total_value == total_value
                && machine.version == version,
            "a rejected prize leaves inventory and version unchanged",
        );
    }

    let last_tier = usize::from(tier) == TIERS - 1;
    let last_position = position == POSITIONS - 1;
    kani::cover!(
        result.is_ok() && last_tier && last_position,
        "last tier and position accepted"
    );
    kani::cover!(
        usize::from(tier) == TIERS && last_position && value > 0,
        "tier out of range"
    );
    kani::cover!(
        last_tier && position == POSITIONS && value > 0,
        "position out of range"
    );
    kani::cover!(
        in_range && !occupied && value == 0,
        "zero value in a free slot"
    );
    kani::cover!(occupied && value > 0, "occupied slot");
}

#[kani::proof]
fn inventory_round_trip() {
    let tier: u8 = kani::any();
    let position: u8 = kani::any();
    let value: u64 = kani::any();
    let version: u64 = kani::any();
    kani::assume(usize::from(tier) < TIERS && position < POSITIONS && value > 0);
    let i = usize::from(tier);
    let bit = 1u128 << position;

    let available: [u128; TIERS] = kani::any();
    kani::assume(available[i] & bit == 0);
    let remaining = available.map(|mask| u16::try_from(mask.count_ones()).unwrap());
    let total_value: [u128; TIERS] = kani::any();
    for (total, count) in total_value.into_iter().zip(remaining) {
        let count = u128::from(count);
        kani::assume(total >= count && total <= count * u128::from(u64::MAX));
    }
    let mut machine = empty_machine(policy(0), version);
    machine.available = available;
    machine.remaining = remaining;
    machine.total_value = total_value;

    let mut inserted_available = available;
    let mut inserted_remaining = remaining;
    let mut inserted_total_value = total_value;
    inserted_available[i] |= bit;
    inserted_remaining[i] += 1;
    inserted_total_value[i] += u128::from(value);

    let inserted = machine.insert(tier, position, value);
    if version == u64::MAX {
        kani::cover!(inserted.is_err(), "insert at maximum version");
        kani::assert(
            inserted == Err(InventoryError::Overflow.into()),
            "insert rejects an overflowing version",
        );
        return;
    }
    kani::assert(
        inserted.is_ok(),
        "insert accepts a free slot and positive value",
    );
    kani::assert(
        machine.available == inserted_available,
        "insert adds only the new slot",
    );
    kani::assert(
        machine.remaining == inserted_remaining,
        "insert adds one to stock",
    );
    kani::assert(
        machine.total_value == inserted_total_value,
        "insert adds the declared value",
    );
    kani::assert(machine.version == version + 1, "insert increments version");
    check_inventory_bounds(&machine);

    let prize = prize(tier, position, value);
    let removed = machine.remove(&prize);
    if version == u64::MAX - 1 {
        kani::cover!(removed.is_err(), "remove at maximum version");
        kani::assert(
            removed == Err(InventoryError::Overflow.into()),
            "remove rejects an overflowing version",
        );
        return;
    }
    kani::assert(removed.is_ok(), "remove accepts the registered prize");
    kani::assert(
        machine.available == available,
        "remove clears only the removed slot",
    );
    kani::assert(
        machine.remaining == remaining,
        "remove subtracts one from stock",
    );
    kani::assert(
        machine.total_value == total_value,
        "remove subtracts the declared value",
    );
    kani::assert(
        machine.version == version + 2,
        "round trip increments version twice",
    );
    check_inventory_bounds(&machine);

    let duplicate = machine.remove(&prize);
    kani::assert(
        duplicate == Err(InventoryError::InvalidPrize.into()),
        "second remove rejects the same slot",
    );
    kani::assert(
        machine.available == available
            && machine.remaining == remaining
            && machine.total_value == total_value
            && machine.version == version + 2,
        "second remove leaves inventory and version unchanged",
    );

    kani::cover!(
        remaining[i] == 0 && inserted.is_ok() && removed.is_ok(),
        "first and last prize"
    );
    kani::cover!(
        remaining[i] == 127 && value == u64::MAX && inserted.is_ok(),
        "last free slot with maximum value"
    );
    kani::cover!(
        remaining[i] > 0 && duplicate.is_err(),
        "duplicate in a nonempty tier"
    );
}

fn pending_ticket() -> Ticket {
    Ticket {
        pool: Pubkey::default(),
        buyer: Pubkey::default(),
        request_id: [0; 16],
        bump: 0,
        odds_version: 0,
        seed: [0; 32],
        randomness: Pubkey::default(),
        deadline_slot: 0,
        payment_mint: Pubkey::default(),
        amount: 0,
        treasury: Pubkey::default(),
        claimed: false,
        state: TicketState::Pending,
        asset: Pubkey::default(),
        tier: 0,
        position: 0,
        declared_value: 0,
        buyback_amount: 0,
        buyback_until: 0,
        available_before: [0; TIERS],
        weights: [0; TIERS],
    }
}

const BUYBACK_SLOTS: u128 = 216_000;

// `inventory_round_trip` proves that `insert` turns an empty machine into this state.
fn machine_with_one_prize(buyback_bps: u16, value: u64) -> Machine {
    let mut machine = empty_machine(policy(buyback_bps), 1);
    machine.available[0] = 1;
    machine.remaining[0] = 1;
    machine.total_value[0] = value.into();
    machine
}

// `record_win_deadline` covers every slot. This harness leaves out only the slots for which
// `record_win` fails, because the transaction then keeps no amount.
#[kani::proof]
fn record_win_amount() {
    let value: u64 = kani::any();
    let bps: u16 = kani::any();
    let slot: u64 = kani::any();
    kani::assume(value > 0 && bps <= 10_000);
    kani::assume(u128::from(slot) + BUYBACK_SLOTS <= u128::from(u64::MAX));
    let mut machine = machine_with_one_prize(bps, value);
    let mut ticket = pending_ticket();
    let result = machine.record_win(&mut ticket, &prize(0, 0, value), slot);
    kani::assert(result.is_ok(), "record win accepts the registered prize");

    // A remainder from 0 through 9,999 means that the amount is the exact quotient rounded down.
    // The amount is also at most the value, because amount * 10,000 <= value * bps <= value * 10,000.
    let scaled = u128::from(value) * u128::from(bps);
    let paid = u128::from(ticket.buyback_amount) * 10_000;
    kani::assert(
        paid <= scaled && scaled - paid < 10_000,
        "buyback amount is the rate rounded down",
    );
    kani::cover!(
        bps == 10_000 && ticket.buyback_amount == u64::MAX,
        "maximum buyback amount"
    );
    kani::cover!(bps == 0, "zero buyback rate");
    kani::cover!(value == 1 && bps == 9_999, "amount rounded down to zero");
}

#[kani::proof]
fn record_win_deadline() {
    let value: u64 = kani::any();
    let bps: u16 = kani::any();
    let slot: u64 = kani::any();
    kani::assume(value > 0 && bps <= 10_000);
    let mut machine = machine_with_one_prize(bps, value);
    let mut ticket = pending_ticket();
    let result = machine.record_win(&mut ticket, &prize(0, 0, value), slot);

    let deadline = u128::from(slot) + BUYBACK_SLOTS;
    if deadline <= u128::from(u64::MAX) {
        kani::assert(result.is_ok(), "record win accepts representable deadline");
        kani::assert(
            u128::from(ticket.buyback_until) == deadline,
            "buyback deadline is exact",
        );
    } else {
        kani::assert(
            result == Err(InventoryError::Overflow.into()),
            "record win rejects overflowing deadline",
        );
    }
    kani::cover!(
        deadline == u128::from(u64::MAX) && result.is_ok(),
        "last representable buyback deadline"
    );
    kani::cover!(
        deadline > u128::from(u64::MAX) && result.is_err(),
        "buyback deadline overflow"
    );
}
