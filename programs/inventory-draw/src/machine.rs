use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;

pub const TIERS: usize = 4;
pub const POSITIONS: u8 = 128;

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, PartialEq, Eq)]
pub struct Policy {
    pub weights: [u32; TIERS],
    pub buyback_bps: u16,
    pub timeout_slots: u64,
}

impl Policy {
    pub fn validate(&self) -> Result<()> {
        require!(
            self.weights.iter().all(|w| *w > 0)
                && self.buyback_bps <= 10_000
                && (10..=216_000).contains(&self.timeout_slots),
            MachineError::InvalidPolicy
        );
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct Machine {
    pub pool_id: u64,
    pub bump: u8,
    pub admin: Pubkey,
    pub quote_signer: Pubkey,
    pub treasury: Pubkey,
    pub currency_mint: Pubkey,
    pub decimals: u8,
    pub price: u64,
    pub policy: Policy,
    pub paused: bool,
    pub version: u64,
    pub pending: Option<Pubkey>,
    pub available: [u128; TIERS],
    pub remaining: [u16; TIERS],
    pub total_value: [u128; TIERS],
}

impl Machine {
    pub fn unlocked(&self) -> Result<()> {
        require!(self.pending.is_none(), MachineError::DrawInProgress);
        Ok(())
    }
    pub fn advance(&mut self) -> Result<()> {
        self.version = self.version.checked_add(1).ok_or(MachineError::Overflow)?;
        Ok(())
    }
    pub fn insert(&mut self, tier: u8, position: u8, value: u64) -> Result<()> {
        require!(
            usize::from(tier) < TIERS && position < POSITIONS && value > 0,
            MachineError::InvalidPrize
        );
        let i = usize::from(tier);
        let bit = 1u128 << position;
        require!(self.available[i] & bit == 0, MachineError::InvalidPrize);
        self.available[i] |= bit;
        self.remaining[i] = self.remaining[i]
            .checked_add(1)
            .ok_or(MachineError::Overflow)?;
        self.total_value[i] = self.total_value[i]
            .checked_add(value.into())
            .ok_or(MachineError::Overflow)?;
        self.advance()
    }
    pub fn remove(&mut self, prize: &Prize) -> Result<()> {
        let i = usize::from(prize.tier);
        let bit = 1u128 << prize.position;
        require!(self.available[i] & bit != 0, MachineError::InvalidPrize);
        self.available[i] &= !bit;
        self.remaining[i] = self.remaining[i]
            .checked_sub(1)
            .ok_or(MachineError::Overflow)?;
        self.total_value[i] = self.total_value[i]
            .checked_sub(prize.declared_value.into())
            .ok_or(MachineError::Overflow)?;
        self.advance()
    }
    pub fn select(&self, output: &[u8; 64]) -> Result<(u8, u8)> {
        let total: u64 = self
            .policy
            .weights
            .iter()
            .zip(self.available)
            .filter(|(_, mask)| *mask != 0)
            .map(|(w, _)| u64::from(*w))
            .sum();
        require!(total > 0, MachineError::Empty);
        let mut ticket = sample(output, b"tier", total)?;
        for (i, &mask) in self.available.iter().enumerate().filter(|(_, m)| **m != 0) {
            let weight = u64::from(self.policy.weights[i]);
            if ticket < weight {
                let rank = sample(output, b"position", u64::from(mask.count_ones()))?;
                let position = (0..POSITIONS)
                    .filter(|p| mask & (1u128 << p) != 0)
                    .nth(rank as usize)
                    .ok_or(MachineError::InvalidPrize)?;
                return Ok((i as u8, position));
            }
            ticket -= weight;
        }
        err!(MachineError::InvalidPrize)
    }
}

// Lemire-style rejection of the short prefix. One digest supplies four independent words.
// Each rejection is below 2^-30 for the largest possible weight sum.
fn sample(output: &[u8; 64], domain: &[u8], n: u64) -> Result<u64> {
    let digest = hashv(&[b"luster-machine/v1/select", domain, output]).to_bytes();
    let threshold = n.wrapping_neg() % n;
    digest
        .as_chunks::<8>()
        .0
        .iter()
        .map(|w| u64::from_le_bytes(*w))
        .find(|w| *w >= threshold)
        .map(|w| w % n)
        .ok_or_else(|| error!(MachineError::SamplingExhausted))
}

#[account]
#[derive(InitSpace)]
pub struct Prize {
    pub pool: Pubkey,
    pub asset: Pubkey,
    pub tier: u8,
    pub position: u8,
    pub declared_value: u64,
    pub rent_payer: Pubkey,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum TicketState {
    Pending,
    Won,
    Refunded,
    BoughtBack,
}

#[account]
#[derive(InitSpace)]
pub struct Ticket {
    pub pool: Pubkey,
    pub buyer: Pubkey,
    pub request_id: [u8; 16],
    pub bump: u8,
    pub odds_version: u64,
    pub seed: [u8; 32],
    pub randomness: Pubkey,
    pub deadline_slot: u64,
    pub payment_mint: Pubkey,
    pub amount: u64,
    pub treasury: Pubkey,
    pub claimed: bool,
    pub state: TicketState,
    pub asset: Pubkey,
    pub tier: u8,
    pub position: u8,
    pub declared_value: u64,
    pub buyback_amount: u64,
    pub buyback_until: u64,
    pub available_before: [u128; TIERS],
    pub weights: [u32; TIERS],
}

pub use crate::InventoryError as MachineError;
