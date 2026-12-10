use anchor_lang::prelude::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct Policy {
    pub admin: Pubkey,
    pub treasury: Pubkey,
    pub fee_bps: u16,
    pub paused: bool,
    #[max_len(8)]
    pub payment_mints: Vec<Pubkey>,
}

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub policy: Policy,
}

impl Market {
    pub fn configure(&mut self, policy: Policy) -> Result<()> {
        require!(
            policy.admin != Pubkey::default()
                && policy.treasury != Pubkey::default()
                && policy.fee_bps <= 1000
                && policy.payment_mints.len() <= 8,
            MarketError::Policy
        );
        for (i, mint) in policy.payment_mints.iter().enumerate() {
            require!(
                *mint != Pubkey::default() && !policy.payment_mints[..i].contains(mint),
                MarketError::Policy
            );
        }
        self.policy = policy.clone();
        emit!(ConfigUpdated { policy });
        Ok(())
    }
    pub fn trading(&self, mint: Pubkey) -> Result<()> {
        require!(!self.policy.paused, MarketError::Paused);
        require!(
            mint == Pubkey::default() || self.policy.payment_mints.contains(&mint),
            MarketError::Currency
        );
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct Listing {
    pub seller: Pubkey,
    pub asset: Pubkey,
    pub collection: Pubkey,
    pub design: Pubkey,
    pub mint: Pubkey,
    pub price: u64,
    pub min_proceeds: u64,
    pub expiry: i64,
}

#[account]
#[derive(InitSpace)]
pub struct Offer {
    pub buyer: Pubkey,
    pub target: Pubkey,
    pub collection_bid: bool,
    pub mint: Pubkey,
    pub price: u64,
    pub expiry: i64,
    pub nonce: u64,
}

pub fn live(price: u64, expiry: i64) -> Result<()> {
    require!(
        price > 0 && expiry > Clock::get()?.unix_timestamp,
        MarketError::Terms
    );
    Ok(())
}

#[event]
pub struct ConfigUpdated {
    pub policy: Policy,
}
#[event]
pub struct Listed {
    pub order: Pubkey,
    pub terms: Listing,
}
#[event]
pub struct ListingUpdated {
    pub order: Pubkey,
    pub terms: Listing,
}
#[event]
pub struct Delisted {
    pub order: Pubkey,
    pub seller: Pubkey,
    pub asset: Pubkey,
    pub expired: bool,
}
#[event]
pub struct OfferMade {
    pub order: Pubkey,
    pub terms: Offer,
}
#[event]
pub struct OfferCancelled {
    pub order: Pubkey,
    pub buyer: Pubkey,
    pub expired: bool,
}
#[event]
pub struct OfferAccepted {
    pub order: Pubkey,
    pub asset: Pubkey,
    pub buyer: Pubkey,
    pub seller: Pubkey,
}
#[event]
pub struct Sold {
    pub order: Pubkey,
    pub asset: Pubkey,
    pub collection: Pubkey,
    pub design: Pubkey,
    pub seller: Pubkey,
    pub buyer: Pubkey,
    pub mint: Pubkey,
    pub price: u64,
    pub fee: u64,
    pub royalty: u64,
    pub timestamp: i64,
}

#[error_code]
pub enum MarketError {
    #[msg("Invalid marketplace configuration")]
    Policy,
    #[msg("Marketplace paused")]
    Paused,
    #[msg("Currency or token extension is unsupported")]
    Currency,
    #[msg("Order expired or invalid terms")]
    Terms,
    #[msg("Expected price or minimum proceeds changed")]
    Price,
    #[msg("Invalid Core asset, collection or plugin")]
    Asset,
    #[msg("Invalid royalty or payment split")]
    Split,
    #[msg("Incorrect payment account or recipient")]
    Recipient,
    #[msg("Missing order authority")]
    Authority,
    #[msg("Incorrect bid target")]
    Target,
}
