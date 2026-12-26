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

// `insert_keeps_stock_equal_to_slots` shows that these bounds hold for every state of a real machine.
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

// The four harnesses below cover an insert, the removal of that prize and a second removal. Each one
// starts from every state that the step before it can leave, so no step has to run after another.

/// A machine whose slot at `tier` and `position` is free. `insert` and `remove` change only that
/// tier, so nothing is assumed about the other tiers.
fn machine_with_free_slot(tier: u8, position: u8) -> Machine {
    kani::assume(usize::from(tier) < TIERS && position < POSITIONS);
    let mut machine = empty_machine(policy(0), kani::any());
    machine.available = kani::any();
    machine.remaining = kani::any();
    machine.total_value = kani::any();
    let i = usize::from(tier);
    let most = u16::from(POSITIONS) - 1;
    kani::assume(machine.available[i] & (1u128 << position) == 0);
    kani::assume(machine.remaining[i] <= most);
    kani::assume(machine.total_value[i] <= largest_total(most));
    machine
}

/// `count` times the largest `u64`, without a multiplication.
fn largest_total(count: u16) -> u128 {
    (u128::from(count) << 64) - u128::from(count)
}

/// `before` with one more prize. This does not call `insert`.
fn with_prize(before: &Machine, prize: &Prize) -> Machine {
    let i = usize::from(prize.tier);
    let mut machine = before.clone();
    machine.available[i] |= 1u128 << prize.position;
    machine.remaining[i] += 1;
    machine.total_value[i] += u128::from(prize.declared_value);
    machine
}

fn any_prize() -> Prize {
    let prize = prize(kani::any(), kani::any(), kani::any());
    kani::assume(prize.declared_value > 0);
    prize
}

#[kani::proof]
fn insert_adds_one_prize() {
    let prize = any_prize();
    let before = machine_with_free_slot(prize.tier, prize.position);
    let expected = with_prize(&before, &prize);
    let mut machine = before.clone();
    let result = machine.insert(prize.tier, prize.position, prize.declared_value);

    let count = before.remaining[usize::from(prize.tier)];
    if before.version == u64::MAX {
        kani::cover!(result.is_err(), "insert at maximum version");
        kani::assert(
            result == Err(InventoryError::Overflow.into()),
            "insert rejects an overflowing version",
        );
        return;
    }
    kani::assert(
        result.is_ok(),
        "insert accepts a free slot and positive value",
    );
    kani::assert(
        machine.available == expected.available,
        "insert adds only the new slot",
    );
    kani::assert(
        machine.remaining == expected.remaining,
        "insert adds one to stock",
    );
    kani::assert(
        machine.total_value == expected.total_value,
        "insert adds the declared value",
    );
    kani::assert(
        machine.version == before.version + 1,
        "insert increments version",
    );
    kani::cover!(count == 0, "first prize of a tier");
    kani::cover!(
        count == 127 && prize.declared_value == u64::MAX,
        "last free slot with maximum value"
    );
}

#[kani::proof]
fn insert_keeps_stock_equal_to_slots() {
    let prize = any_prize();
    let mut machine = machine_with_free_slot(prize.tier, prize.position);
    let i = usize::from(prize.tier);
    let count = machine.remaining[i];
    kani::assume(u32::from(count) == machine.available[i].count_ones());
    kani::assume(machine.total_value[i] >= u128::from(count));
    kani::assume(machine.total_value[i] <= largest_total(count));

    if machine
        .insert(prize.tier, prize.position, prize.declared_value)
        .is_ok()
    {
        let count = machine.remaining[i];
        let total = machine.total_value[i];
        kani::assert(
            u32::from(count) == machine.available[i].count_ones(),
            "stock matches occupied slots",
        );
        kani::assert(
            total >= u128::from(count) && total <= largest_total(count),
            "total is within the range of the occupied prizes",
        );
        kani::cover!(count == 1, "one occupied slot");
        kani::cover!(
            count == 128 && total == largest_total(128),
            "full tier with maximum values"
        );
    }
}

#[kani::proof]
fn remove_takes_one_prize() {
    let prize = any_prize();
    let others = machine_with_free_slot(prize.tier, prize.position);
    let mut machine = with_prize(&others, &prize);
    let result = machine.remove(&prize);

    let count = others.remaining[usize::from(prize.tier)];
    if others.version == u64::MAX {
        kani::cover!(result.is_err(), "remove at maximum version");
        kani::assert(
            result == Err(InventoryError::Overflow.into()),
            "remove rejects an overflowing version",
        );
        return;
    }
    kani::assert(result.is_ok(), "remove accepts the registered prize");
    kani::assert(
        machine.available == others.available,
        "remove clears only the removed slot",
    );
    kani::assert(
        machine.remaining == others.remaining,
        "remove subtracts one from stock",
    );
    kani::assert(
        machine.total_value == others.total_value,
        "remove subtracts the declared value",
    );
    kani::assert(
        machine.version == others.version + 1,
        "remove increments version",
    );
    kani::cover!(count == 0, "last prize of a tier");
    kani::cover!(
        count == 127 && prize.declared_value == u64::MAX,
        "full tier with maximum value"
    );
}

#[kani::proof]
fn remove_rejects_a_free_slot() {
    let prize = any_prize();
    let before = machine_with_free_slot(prize.tier, prize.position);
    let mut machine = before.clone();
    let result = machine.remove(&prize);
    kani::assert(
        result == Err(InventoryError::InvalidPrize.into()),
        "remove rejects a free slot",
    );
    kani::assert(
        machine.available == before.available
            && machine.remaining == before.remaining
            && machine.total_value == before.total_value
            && machine.version == before.version,
        "a rejected removal leaves inventory and version unchanged",
    );
    kani::cover!(
        before.remaining[usize::from(prize.tier)] > 0,
        "free slot in a stocked tier"
    );
    kani::cover!(
        before.available == [0; TIERS] && before.version == u64::MAX,
        "empty machine at maximum version"
    );
}

pub(super) fn pending_ticket() -> Ticket {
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

// `insert_adds_one_prize` proves that `insert` turns an empty machine into this state.
pub(super) fn machine_with_one_prize(buyback_bps: u16, value: u64) -> Machine {
    let mut machine = empty_machine(policy(buyback_bps), 1);
    machine.available[0] = 1;
    machine.remaining[0] = 1;
    machine.total_value[0] = value.into();
    machine
}

// Anchor puts the name and the message of an error next to its number. Only the number decides whether
// two errors are equal, so no property reads the text. Without these stubs, Kani can build the
// strings of every variant at a place that converts an error.
pub(super) fn no_error_name(_: &InventoryError) -> String {
    String::new()
}

pub(super) fn no_error_text(
    _: &InventoryError,
    _: &mut std::fmt::Formatter<'_>,
) -> std::fmt::Result {
    Ok(())
}

/// One win at the rate `bps`. Returns the declared value and the buyback amount.
///
/// `record_win_deadline` covers every slot. This check leaves out only the slots for which
/// `record_win` fails, because the transaction then keeps no amount.
fn check_win_amount(bps: u16) -> (u64, u64) {
    let value: u64 = kani::any();
    let slot: u64 = kani::any();
    kani::assume(value > 0);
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
    (value, ticket.buyback_amount)
}

// The next two harnesses split the rates at a power of two and cover 0 through 10,000 together. The
// lower rates have 13 bits, so the width of the product already shows that the amount fits in a u64.
const RATE_SPLIT: u16 = 8_192;

#[kani::proof]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
fn record_win_amount_at_a_lower_rate() {
    let bps: u16 = kani::any();
    kani::assume(bps < RATE_SPLIT);
    let (value, amount) = check_win_amount(bps);
    kani::cover!(bps == 0, "zero buyback rate");
    kani::cover!(
        value == 1 && bps == RATE_SPLIT - 1 && amount == 0,
        "lower rate rounded down to zero"
    );
}

#[kani::proof]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
fn record_win_amount_at_a_higher_rate() {
    let bps: u16 = kani::any();
    kani::assume((RATE_SPLIT..=10_000).contains(&bps));
    let (value, amount) = check_win_amount(bps);
    kani::cover!(
        bps == 10_000 && amount == u64::MAX,
        "maximum buyback amount"
    );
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
