use crate::machine::{POSITIONS, TIERS};
use crate::selection::{fixed_serial, weighted_position};
use crate::{InventoryError, Pool, FULL, SIZE};
use anchor_lang::prelude::Pubkey;
use solana_sysvar::slot_hashes::SlotHashes;
use std::ops::Deref;
use std::sync::atomic::{AtomicU8, Ordering::Relaxed};

// hashv's return type is also the value type of SlotHashes in this dependency graph.
trait SlotHashValue {
    type Hash;
}

impl<T> SlotHashValue for (u64, T) {
    type Hash = T;
}

type Hash = <<<SlotHashes as Deref>::Target as IntoIterator>::Item as SlotHashValue>::Hash;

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

#[kani::proof]
#[kani::unwind(129)]
#[kani::stub(solana_sha256_hasher::hashv, two_digests)]
fn fixed_selects_occupied_serial() {
    let seed: [u8; 32] = kani::any();
    let mask: u128 = kani::any();
    kani::assume(mask != 0 && mask & !FULL == 0);
    let result = fixed_serial(&seed, mask);
    kani::assert(
        result.is_ok(),
        "fixed selection returns a serial after accepting a digest",
    );
    if let Ok(serial) = result {
        let in_range = (1..=SIZE).contains(&serial);
        kani::assert(in_range, "fixed serial is in range");
        if in_range {
            kani::assert(
                mask & (1u128 << (serial - 1)) != 0,
                "fixed serial is in stock",
            );
        }
        kani::cover!(serial == 1, "first serial");
        kani::cover!(serial == SIZE, "last serial");
        kani::cover!(DIGESTS.load(Relaxed) == 2, "fixed selection retries");
    }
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

#[kani::proof]
#[kani::unwind(129)]
#[kani::stub(solana_sha256_hasher::hashv, two_digests)]
fn fixed_draw_updates_stock() {
    let seed: [u8; 32] = kani::any();
    let before = sealed_pool(kani::any());
    // `fixed_rejects_empty_mask` and `fixed_selects_occupied_serial` decide when this is `Ok`.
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

#[kani::proof]
#[kani::unwind(129)]
#[kani::stub(solana_sha256_hasher::hashv, two_digests_per_sample)]
fn weighted_selects_eligible_prize() {
    let seed: [u8; 32] = kani::any();
    let weights: [u32; TIERS] = kani::any();
    let available: [u128; TIERS] = kani::any();
    let has_eligible_tier = (0..TIERS).any(|i| weights[i] != 0 && available[i] != 0);
    let result = weighted_position(&seed, &weights, &available);

    kani::assert(
        result.is_ok() == has_eligible_tier,
        "weighted result requires an eligible tier",
    );
    if let Ok((tier, position)) = result {
        let tier = usize::from(tier);
        kani::assert(tier < TIERS, "weighted tier is in range");
        kani::assert(position < POSITIONS, "weighted position is in range");
        if tier < TIERS && position < POSITIONS {
            kani::assert(weights[tier] != 0, "weighted tier has positive weight");
            kani::assert(available[tier] != 0, "weighted tier has stock");
            kani::assert(
                available[tier] & (1u128 << position) != 0,
                "weighted position is in stock",
            );
        }
        kani::cover!(
            tier == TIERS - 1 && position == POSITIONS - 1,
            "last tier and position"
        );
        kani::cover!(
            (0..TIERS).any(|i| weights[i] == 0 && available[i] != 0),
            "stocked zero-weight tier",
        );
        kani::cover!(
            (0..TIERS).any(|i| weights[i] != 0 && available[i] == 0),
            "weighted empty tier",
        );
        kani::cover!(
            RETRIES.load(Relaxed) == 2,
            "tier and position selection both retry"
        );
    }
    kani::cover!(
        available != [0; TIERS] && result.is_err(),
        "stock with no eligible tier"
    );
}
