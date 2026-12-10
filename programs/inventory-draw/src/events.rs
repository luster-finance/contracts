use anchor_lang::prelude::*;

#[event]
pub struct PoolCreated {
    pub pool: Pubkey,
    pub pool_id: u64,
    pub admin: Pubkey,
    pub quote_signer: Pubkey,
    pub treasury: Pubkey,
    pub currency_mint: Pubkey,
    pub decimals: u8,
    pub ticket_price: u64,
    pub weights: [u32; 4],
    pub buyback_bps: u16,
    pub timeout_slots: u64,
    pub version: u64,
    pub paused: bool,
}

#[event]
pub struct PoolUpdated {
    pub pool: Pubkey,
    pub admin: Pubkey,
    pub quote_signer: Pubkey,
    pub treasury: Pubkey,
    pub weights: [u32; 4],
    pub buyback_bps: u16,
    pub timeout_slots: u64,
    pub version: u64,
    pub paused: bool,
}

#[event]
pub struct PriceChanged {
    pub pool: Pubkey,
    pub admin: Pubkey,
    pub currency_mint: Pubkey,
    pub old_price: u64,
    pub ticket_price: u64,
    pub version: u64,
}

#[event]
pub struct PrizeRegistered {
    pub pool: Pubkey,
    pub prize: Pubkey,
    pub asset: Pubkey,
    pub admin: Pubkey,
    pub tier: u8,
    pub position: u8,
    pub declared_value: u64,
    pub version: u64,
}

#[event]
pub struct PrizeRemoved {
    pub pool: Pubkey,
    pub prize: Pubkey,
    pub asset: Pubkey,
    pub admin: Pubkey,
    pub tier: u8,
    pub position: u8,
    pub declared_value: u64,
    pub version: u64,
}

#[event]
pub struct DrawRequested {
    pub pool: Pubkey,
    pub receipt: Pubkey,
    pub buyer: Pubkey,
    pub request_id: [u8; 16],
    pub seed: [u8; 32],
    pub randomness: Pubkey,
    pub version: u64,
    pub payment_mint: Pubkey,
    pub amount: u64,
    pub ticket_price: u64,
    pub deadline_slot: u64,
}

#[event]
pub struct DrawFulfilled {
    pub pool: Pubkey,
    pub receipt: Pubkey,
    pub buyer: Pubkey,
    pub seed: [u8; 32],
    pub randomness: Pubkey,
    pub odds_version: u64,
    pub version: u64,
    pub tier: u8,
    pub position: u8,
    pub prize: Pubkey,
    pub asset: Pubkey,
    pub declared_value: u64,
    pub buyback_amount: u64,
    pub available_before: [u128; 4],
}

#[event]
pub struct BuybackExecuted {
    pub pool: Pubkey,
    pub receipt: Pubkey,
    pub buyer: Pubkey,
    pub prize: Pubkey,
    pub asset: Pubkey,
    pub tier: u8,
    pub position: u8,
    pub declared_value: u64,
    pub currency_mint: Pubkey,
    pub amount: u64,
    pub version: u64,
}

#[event]
pub struct DrawRefunded {
    pub pool: Pubkey,
    pub receipt: Pubkey,
    pub buyer: Pubkey,
    pub randomness: Pubkey,
    pub seed: [u8; 32],
    pub payment_mint: Pubkey,
    pub amount: u64,
    pub deadline_slot: u64,
}

#[event]
pub struct PaymentClaimed {
    pub pool: Pubkey,
    pub receipt: Pubkey,
    pub buyer: Pubkey,
    pub recipient: Pubkey,
    pub payment_mint: Pubkey,
    pub amount: u64,
    pub refunded: bool,
}

#[event]
pub struct TreasuryWithdrawn {
    pub pool: Pubkey,
    pub admin: Pubkey,
    pub treasury: Pubkey,
    pub currency_mint: Pubkey,
    pub amount: u64,
}
