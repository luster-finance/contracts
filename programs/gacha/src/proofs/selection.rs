use crate::machine::{POSITIONS, TIERS};
use crate::selection::{fixed_serial, weighted_position};
use crate::{InventoryError, Pool, FULL, SIZE};
use anchor_lang::prelude::{Pubkey, Result};
use solana_sysvar::slot_hashes::SlotHashes;
use std::ops::Deref;
use std::sync::atomic::{AtomicU8, Ordering::Relaxed};

// hashv's return type is also the value type of SlotHashes in this dependency graph.
pub(super) trait SlotHashValue {
    type Hash;
}

impl<T> SlotHashValue for (u64, T) {
    type Hash = T;
}

pub(super) type Hash =
    <<<SlotHashes as Deref>::Target as IntoIterator>::Item as SlotHashValue>::Hash;

static DIGESTS: AtomicU8 = AtomicU8::new(0);
static RETRIES: AtomicU8 = AtomicU8::new(0);

fn two_digests(_: &[&[u8]]) -> Hash {
    kani::assume(DIGESTS.fetch_add(1, Relaxed) < 2);
    Hash::new_from_array(kani::any())
}

// `sample` hashes three parts first and two parts on each retry. Counting from the first hash
// gives the tier and the position two digests each.
fn two_digests_per_sample(parts: &[&[u8]]) -> Hash {
    if parts.len() == 3 {
        DIGESTS.store(0, Relaxed);
    } else {
        RETRIES.fetch_add(1, Relaxed);
    }
    two_digests(parts)
}

#[kani::proof]
#[kani::stub(solana_sha256_hasher::hashv, two_digests)]
fn fixed_rejects_empty_mask() {
    let seed: [u8; 32] = kani::any();
    let result = fixed_serial(&seed, 0);
    kani::cover!(true, "empty fixed inventory reaches the result");
    kani::assert(
        result == Err(InventoryError::SoldOut.into()),
        "empty fixed inventory returns SoldOut",
    );
}

fn check_serial(mask: u128, serial: u8) {
    let in_range = (1..=SIZE).contains(&serial);
    kani::assert(in_range, "fixed serial is in range");
    if in_range {
        kani::assert(
            mask & (1u128 << (serial - 1)) != 0,
            "fixed serial is in stock",
        );
    }
}

// `fixed_serial` maps an accepted word to the rank `word % stock`. With 128 in place of the stock,
// it accepts the first word, and the word gives any rank from 0 through 127. A real rank is below 100.
fn stock_of_128(_: u128) -> u32 {
    128
}

fn one_digest(_: &[&[u8]]) -> Hash {
    kani::assume(DIGESTS.fetch_add(1, Relaxed) == 0);
    Hash::new_from_array(kani::any())
}

#[kani::proof]
#[kani::unwind(101)]
#[kani::stub(solana_sha256_hasher::hashv, one_digest)]
#[kani::stub(u128::count_ones, stock_of_128)]
fn fixed_selects_occupied_serial() {
    let seed: [u8; 32] = kani::any();
    let mask: u128 = kani::any();
    kani::assume(mask != 0 && mask & !FULL == 0);
    let result = fixed_serial(&seed, mask);
    if let Ok(serial) = result {
        check_serial(mask, serial);
        kani::cover!(serial == 1, "first serial");
        kani::cover!(serial == SIZE, "last serial");
    }
    kani::cover!(result.is_err(), "rank above the stock");
}

static RANK: AtomicU8 = AtomicU8::new(0);

fn digest_of_rank(_: &[&[u8]]) -> Hash {
    kani::assume(DIGESTS.fetch_add(1, Relaxed) == 0);
    let mut digest = [0; 32];
    digest[0] = RANK.load(Relaxed);
    Hash::new_from_array(digest)
}

fn serial_of_rank(mask: u128, rank: u8) -> Result<u8> {
    DIGESTS.store(0, Relaxed);
    RANK.store(rank, Relaxed);
    let seed: [u8; 32] = kani::any();
    fixed_serial(&seed, mask)
}

// The next three harnesses show that each rank below the stock has its own serial. Any stock comes
// from the empty one in steps: move every serial up by one, then leave serial 1 free or fill it.
// A free serial 1 changes no rank. A filled one takes rank 0 and raises the other ranks by one.
#[kani::proof]
#[kani::unwind(101)]
#[kani::stub(solana_sha256_hasher::hashv, digest_of_rank)]
#[kani::stub(u128::count_ones, stock_of_128)]
fn fixed_gives_rank_zero_to_the_first_serial() {
    let mask: u128 = kani::any();
    kani::assume(mask & !FULL == 0 && mask & 1 != 0);
    kani::assert(
        serial_of_rank(mask, 0) == Ok(1),
        "rank zero selects an occupied first serial",
    );
    kani::cover!(mask == 1, "only the first serial");
    kani::cover!(mask == FULL, "full pool");
}

/// Any stock that leaves the last serial free, so that every serial can move up by one.
fn stock_below_last_serial() -> u128 {
    let mask: u128 = kani::any();
    kani::assume(mask & !(FULL >> 1) == 0);
    mask
}

#[kani::proof]
#[kani::unwind(101)]
#[kani::stub(solana_sha256_hasher::hashv, digest_of_rank)]
#[kani::stub(u128::count_ones, stock_of_128)]
fn fixed_passes_a_free_first_serial() {
    let mask = stock_below_last_serial();
    let rank: u8 = kani::any();
    kani::assume(rank < SIZE);
    let before = serial_of_rank(mask, rank);
    let after = serial_of_rank(mask << 1, rank);
    if let Ok(serial) = before {
        kani::assert(
            after == Ok(serial + 1),
            "a free first serial keeps each rank",
        );
        kani::cover!(serial == 1, "first serial moves up");
        kani::cover!(rank == SIZE - 2, "last rank moves up");
    }
}

#[kani::proof]
#[kani::unwind(101)]
#[kani::stub(solana_sha256_hasher::hashv, digest_of_rank)]
#[kani::stub(u128::count_ones, stock_of_128)]
fn fixed_counts_an_occupied_first_serial() {
    let mask = stock_below_last_serial();
    let rank: u8 = kani::any();
    kani::assume(rank > 0 && rank < SIZE);
    let before = serial_of_rank(mask, rank - 1);
    let after = serial_of_rank(mask << 1 | 1, rank);
    if let Ok(serial) = before {
        kani::assert(
            after == Ok(serial + 1),
            "an occupied first serial raises each rank by one",
        );
        kani::cover!(serial == 1, "first serial moves up");
        kani::cover!(rank == SIZE - 1, "last rank of a full pool");
    }
}

// All sixteen words of two digests, with the real count. The loop over the words uses the mask only
// through its count and through the search that the harnesses above cover for every mask. Only a
// stock of three rejects a word here, and the word is zero.
#[kani::proof]
#[kani::unwind(9)]
#[kani::stub(solana_sha256_hasher::hashv, two_digests)]
fn fixed_selection_reads_two_digests() {
    let seed: [u8; 32] = kani::any();
    let mask = first_four_slots(kani::any());
    kani::assume(mask != 0);
    let result = fixed_serial(&seed, mask);
    kani::assert(
        result.is_ok(),
        "fixed selection returns a serial after accepting a digest",
    );
    if let Ok(serial) = result {
        check_serial(mask, serial);
        kani::cover!(serial == 4, "last of the four serials");
        kani::cover!(DIGESTS.load(Relaxed) == 2, "fixed selection retries");
    }
}

fn first_four_slots(slots: u8) -> u128 {
    u128::from(slots % 16)
}

// `seed` sets the full mask once, while `settled` is zero. `take_serial` is the only later write
// of either field, so every sealed pool has `settled` equal to the number of serials taken.
fn sealed_pool(available: u128) -> Pool {
    kani::assume(available & !FULL == 0);
    Pool {
        admin: Pubkey::default(),
        seeded: SIZE,
        settled: SIZE - available.count_ones() as u8,
        root: [0; 32],
        available,
        queue: vec![],
    }
}

fn check_taken(pool: &Pool, before: &Pool, serial: u8) {
    kani::assert(
        before.available ^ pool.available == 1u128 << (serial - 1),
        "taking a serial clears only its slot",
    );
    kani::assert(
        pool.available.count_ones() + 1 == before.available.count_ones(),
        "taking a serial lowers stock by one",
    );
    kani::assert(
        u16::from(pool.settled) == u16::from(before.settled) + 1,
        "taking a serial raises settled by one",
    );
}

#[kani::proof]
fn take_serial_updates_stock() {
    let before = sealed_pool(kani::any());
    let serial: u8 = kani::any();
    kani::assume((1..=SIZE).contains(&serial));
    kani::assume(before.available & (1u128 << (serial - 1)) != 0);
    let mut pool = before.clone();
    pool.take_serial(serial);
    check_taken(&pool, &before, serial);
    kani::cover!(before.settled == 0 && serial == 1, "first serial taken");
    kani::cover!(
        pool.settled == SIZE && pool.available == 0 && serial == SIZE,
        "last serial taken"
    );
}

// `fixed_rejects_empty_mask` and `fixed_selects_occupied_serial` show that `fixed_serial` returns
// nothing else.
pub(super) fn any_serial_in_stock(_: &[u8], mask: u128) -> Result<u8> {
    let serial: u8 = kani::any();
    if (1..=SIZE).contains(&serial) && mask & (1u128 << (serial - 1)) != 0 {
        Ok(serial)
    } else {
        Err(InventoryError::SoldOut.into())
    }
}

#[kani::proof]
#[kani::stub(crate::selection::fixed_serial, any_serial_in_stock)]
fn fixed_draw_updates_stock() {
    let seed: [u8; 32] = kani::any();
    let before = sealed_pool(kani::any());
    if let Ok(serial) = fixed_serial(&seed, before.available) {
        let mut pool = before.clone();
        pool.take_serial(serial);
        check_taken(&pool, &before, serial);
        kani::cover!(before.settled == 0, "first draw of a full pool");
        kani::cover!(pool.settled == SIZE, "draw of the last serial");
    }
}

#[kani::proof]
#[kani::stub(solana_sha256_hasher::hashv, two_digests_per_sample)]
fn weighted_rejects_empty_inventory() {
    let seed: [u8; 32] = kani::any();
    let weights: [u32; TIERS] = kani::any();
    let result = weighted_position(&seed, &weights, &[0; TIERS]);
    kani::cover!(true, "empty weighted inventory reaches the result");
    kani::assert(
        result == Err(InventoryError::Empty.into()),
        "empty weighted inventory returns Empty",
    );
}

// All weights and both draws with up to two digests each, with the real `sample`. The tier depends on
// a mask only through whether it is empty, so four slots in each tier give every case of the tier.
#[kani::proof]
#[kani::unwind(6)]
#[kani::stub(solana_sha256_hasher::hashv, two_digests_per_sample)]
fn weighted_selects_eligible_tier() {
    let seed: [u8; 32] = kani::any();
    let weights: [u32; TIERS] = kani::any();
    let available: [u128; TIERS] = [
        first_four_slots(kani::any()),
        first_four_slots(kani::any()),
        first_four_slots(kani::any()),
        first_four_slots(kani::any()),
    ];
    let has_eligible_tier = (0..TIERS).any(|i| weights[i] != 0 && available[i] != 0);
    let result = weighted_position(&seed, &weights, &available);

    kani::assert(
        result.is_ok() == has_eligible_tier,
        "weighted result requires an eligible tier",
    );
    if let Ok((tier, position)) = result {
        let tier = usize::from(tier);
        kani::assert(tier < TIERS, "weighted tier is in range");
        if tier < TIERS {
            kani::assert(weights[tier] != 0, "weighted tier has positive weight");
            kani::assert(available[tier] != 0, "weighted tier has stock");
            check_position(available[tier], position);
        }
        kani::cover!(
            tier == TIERS - 1 && position == 3,
            "last tier and last of the four positions"
        );
        kani::cover!(
            (0..TIERS).any(|i| weights[i] == 0 && available[i] != 0),
            "stocked zero-weight tier"
        );
        kani::cover!(
            (0..TIERS).any(|i| weights[i] != 0 && available[i] == 0),
            "weighted empty tier"
        );
        kani::cover!(
            RETRIES.load(Relaxed) == 2,
            "tier and position selection both retry"
        );
    }
    // Comparing whole arrays would loop over their 64 bytes and exceed the unwind limit.
    kani::cover!(
        available.iter().any(|mask| *mask != 0) && result.is_err(),
        "stock with no eligible tier"
    );
}

fn check_position(mask: u128, position: u8) {
    kani::assert(position < POSITIONS, "weighted position is in range");
    if position < POSITIONS {
        kani::assert(
            mask & (1u128 << position) != 0,
            "weighted position is in stock",
        );
    }
}

// `sample` ends with a remainder of `n`, so its result is below `n`.
fn any_below(_: &[u8], _: &[u8], n: u64) -> Result<u64> {
    kani::assert(n > 0, "a draw has at least one choice");
    let value = kani::any();
    kani::assume(value < n);
    Ok(value)
}

// The search for the position uses only the mask of the chosen tier. Stock in the last tier alone
// keeps one copy of that search in the proof.
fn last_tier(mask: u128) -> [u128; TIERS] {
    let mut available = [0; TIERS];
    available[TIERS - 1] = mask;
    available
}

#[kani::proof]
#[kani::unwind(129)]
#[kani::stub(crate::selection::sample, any_below)]
fn weighted_selects_occupied_position() {
    let seed: [u8; 32] = kani::any();
    let weights: [u32; TIERS] = kani::any();
    let mask: u128 = kani::any();
    let result = weighted_position(&seed, &weights, &last_tier(mask));
    if let Ok((_, position)) = result {
        check_position(mask, position);
        kani::cover!(position == 0, "first position");
        kani::cover!(position == POSITIONS - 1, "last position");
    }
}

fn tier_or_rank(output: &[u8], domain: &[u8], n: u64) -> Result<u64> {
    if domain.len() == b"tier".len() {
        any_below(output, domain, n)
    } else {
        Ok(RANK.load(Relaxed).into())
    }
}

fn position_of_rank(weights: &[u32; TIERS], mask: u128, rank: u8) -> Result<(u8, u8)> {
    RANK.store(rank, Relaxed);
    let seed: [u8; 32] = kani::any();
    weighted_position(&seed, weights, &last_tier(mask))
}

fn weights_with_last_tier() -> [u32; TIERS] {
    let weights: [u32; TIERS] = kani::any();
    kani::assume(weights[TIERS - 1] != 0);
    weights
}

// These three harnesses show that each rank below the stock has its own position, in the same steps
// as the three harnesses for the serials.
#[kani::proof]
#[kani::unwind(129)]
#[kani::stub(crate::selection::sample, tier_or_rank)]
fn weighted_gives_rank_zero_to_the_first_position() {
    let mask: u128 = kani::any();
    kani::assume(mask & 1 != 0);
    kani::assert(
        position_of_rank(&weights_with_last_tier(), mask, 0) == Ok((TIERS as u8 - 1, 0)),
        "rank zero selects an occupied first position",
    );
    kani::cover!(mask == 1, "only the first position");
    kani::cover!(mask == u128::MAX, "full tier");
}

#[kani::proof]
#[kani::unwind(129)]
#[kani::stub(crate::selection::sample, tier_or_rank)]
fn weighted_passes_a_free_first_position() {
    let weights = weights_with_last_tier();
    let mask = kani::any::<u128>() >> 1;
    let rank: u8 = kani::any();
    kani::assume(rank < POSITIONS);
    let before = position_of_rank(&weights, mask, rank);
    let after = position_of_rank(&weights, mask << 1, rank);
    if let Ok((tier, position)) = before {
        kani::assert(
            after == Ok((tier, position + 1)),
            "a free first position keeps each rank",
        );
        kani::cover!(position == 0, "first position moves up");
        kani::cover!(rank == POSITIONS - 2, "last rank moves up");
    }
}

#[kani::proof]
#[kani::unwind(129)]
#[kani::stub(crate::selection::sample, tier_or_rank)]
fn weighted_counts_an_occupied_first_position() {
    let weights = weights_with_last_tier();
    let mask = kani::any::<u128>() >> 1;
    let rank: u8 = kani::any();
    kani::assume(rank > 0 && rank < POSITIONS);
    let before = position_of_rank(&weights, mask, rank - 1);
    let after = position_of_rank(&weights, mask << 1 | 1, rank);
    if let Ok((tier, position)) = before {
        kani::assert(
            after == Ok((tier, position + 1)),
            "an occupied first position raises each rank by one",
        );
        kani::cover!(position == 0, "first position moves up");
        kani::cover!(rank == POSITIONS - 1, "last rank of a full tier");
    }
}
