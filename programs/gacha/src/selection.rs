use crate::{
    machine::{POSITIONS, TIERS},
    InventoryError, SIZE,
};
use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;

// Reject the short prefix of the u32 domain, then map uniformly onto ascending live serials.
pub(super) fn fixed_serial(output: &[u8], mask: u128) -> Result<u8> {
    let n = mask.count_ones();
    require!(n > 0, InventoryError::SoldOut);
    let threshold = n.wrapping_neg() % n;
    for round in 0u32.. {
        let hash = hashv(&[b"luster-inventory/select", output, &round.to_le_bytes()]).to_bytes();
        for &bytes in hash.as_chunks::<4>().0 {
            let value = u32::from_le_bytes(bytes);
            if value >= threshold {
                return (1..=SIZE)
                    .filter(|i| mask & (1u128 << (i - 1)) != 0)
                    .nth((value % n) as usize)
                    .ok_or_else(|| error!(InventoryError::SoldOut));
            }
        }
    }
    unreachable!()
}

pub(super) fn weighted_position(
    output: &[u8],
    weights: &[u32; TIERS],
    available: &[u128; TIERS],
) -> Result<(u8, u8)> {
    let total: u64 = weights
        .iter()
        .zip(available.iter().copied())
        .filter(|(_, mask)| *mask != 0)
        .map(|(w, _)| u64::from(*w))
        .sum();
    require!(total > 0, InventoryError::Empty);
    let mut ticket = sample(output, b"tier", total)?;
    for (i, &mask) in available.iter().enumerate().filter(|(_, m)| **m != 0) {
        let weight = u64::from(weights[i]);
        if ticket < weight {
            let rank = sample(output, b"position", u64::from(mask.count_ones()))?;
            let position = (0..POSITIONS)
                .filter(|p| mask & (1u128 << p) != 0)
                .nth(rank as usize)
                .ok_or(InventoryError::InvalidPrize)?;
            return Ok((i as u8, position));
        }
        ticket -= weight;
    }
    err!(InventoryError::InvalidPrize)
}

// Reject the short prefix before reducing modulo n. One digest supplies four words.
// Each rejection is below 2^-30 for the largest possible weight sum.
fn sample(output: &[u8], domain: &[u8], n: u64) -> Result<u64> {
    let mut digest = hashv(&[b"luster-machine/select", domain, output]).to_bytes();
    let threshold = n.wrapping_neg() % n;
    loop {
        if let Some(value) = digest
            .as_chunks::<8>()
            .0
            .iter()
            .map(|w| u64::from_le_bytes(*w))
            .find(|w| *w >= threshold)
        {
            return Ok(value % n);
        }
        // Callers derive a 32-byte selection seed, so an all-rejected digest is rehashed.
        require!(output.len() == 32, InventoryError::SamplingExhausted);
        digest = hashv(&[b"luster-machine/magic-retry", &digest]).to_bytes();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fifo_selection_uses_one_based_live_serials() {
        let available = 1 | (1 << 51) | (1 << 99);
        assert_eq!(fixed_serial(&[0; 64], available).unwrap(), 100);
        assert_eq!(fixed_serial(&[1; 64], available).unwrap(), 52);
        assert_eq!(fixed_serial(&[1; 64], 1).unwrap(), 1);
        assert!(fixed_serial(&[0; 64], 0).is_err());
    }
}
