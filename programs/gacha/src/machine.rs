use anchor_lang::prelude::*;

pub const TIERS: usize = 4;
pub const POSITIONS: u8 = 128;
/// The runtime keeps 512 slot hashes. Half of them leaves 256 slots after the latest settlement
/// for anyone to compare the recorded hash with the chain.
pub const MAX_TIMEOUT_SLOTS: u64 = 256;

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
                && (10..=MAX_TIMEOUT_SLOTS).contains(&self.timeout_slots),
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

#[cfg(test)]
mod tests {
    use super::*;

    fn select(pool: &Machine, byte: u8) -> Result<(u8, u8)> {
        crate::selection::weighted_position(&[byte; 32], &pool.policy.weights, &pool.available)
    }

    fn machine() -> Machine {
        let data = vec![0u8; 8 + Machine::INIT_SPACE];
        let mut p = Machine::try_deserialize_unchecked(&mut data.as_slice()).unwrap();
        p.policy = Policy {
            weights: [80, 15, 4, 1],
            buyback_bps: 8500,
            timeout_slots: 35,
        };
        p
    }

    #[test]
    fn the_deadline_stays_within_10_to_256_slots() {
        let mut policy = machine().policy;
        for (timeout_slots, valid) in [(9, false), (10, true), (256, true), (257, false)] {
            policy.timeout_slots = timeout_slots;
            let expected = if valid {
                Ok(())
            } else {
                err!(MachineError::InvalidPolicy)
            };
            assert_eq!(policy.validate(), expected, "{timeout_slots} slots");
        }
    }

    #[test]
    fn weighted_selection_matches_independent_vectors_and_renormalizes() {
        let mut p = machine();
        assert!(select(&p, 0).is_err());
        for tier in 0..4 {
            for position in [0, 32, 127] {
                p.insert(tier, position, 10).unwrap();
            }
        }
        assert_eq!(select(&p, 0).unwrap(), (0, 127));
        assert_eq!(select(&p, 4).unwrap(), (0, 0));
        assert_eq!(select(&p, 6).unwrap(), (0, 127));
        for tier in 0..3 {
            for position in [0, 32, 127] {
                p.remove(&Prize {
                    pool: Pubkey::default(),
                    asset: Pubkey::default(),
                    tier,
                    position,
                    declared_value: 10,
                    rent_payer: Pubkey::default(),
                })
                .unwrap();
            }
        }
        assert_eq!(select(&p, 0).unwrap(), (3, 127));
        assert_eq!(p.total_value, [0, 0, 0, 30]);
        assert_eq!(p.remaining, [0, 0, 0, 3]);
    }

    #[test]
    fn removing_the_last_prize_empties_the_tier_and_changes_quote_version() {
        let mut pool = machine();
        let prize = Prize {
            pool: Pubkey::default(),
            asset: Pubkey::default(),
            tier: 2,
            position: 127,
            declared_value: 17,
            rent_payer: Pubkey::default(),
        };
        pool.insert(prize.tier, prize.position, prize.declared_value)
            .unwrap();
        assert_eq!(select(&pool, 0).unwrap(), (2, 127));
        let version = pool.version;
        pool.remove(&prize).unwrap();
        assert_eq!(
            (pool.available[2], pool.remaining[2], pool.total_value[2]),
            (0, 0, 0)
        );
        assert_eq!(pool.version, version + 1);
        assert!(select(&pool, 0).is_err());
    }

    #[test]
    fn maximum_inventory_weights_and_declared_values_fit() {
        let mut p = machine();
        p.policy.weights = [u32::MAX; 4];
        for tier in 0..4 {
            for pos in 0..128 {
                p.insert(tier, pos, u64::MAX).unwrap();
            }
        }
        assert!(select(&p, 255).is_ok());
        assert_eq!(p.available, [u128::MAX; 4]);
        assert_eq!(p.remaining, [128; 4]);
        assert_eq!(p.total_value, [128 * u128::from(u64::MAX); 4]);
        assert!(p.insert(0, 127, 1).is_err());
        assert!(p.insert(0, 128, 1).is_err());
        assert!(p.insert(4, 0, 1).is_err());
    }
}
