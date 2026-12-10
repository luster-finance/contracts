use crate::{program, state::*};
use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, program::Marketplace>,
    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()))]
    pub program_data: Account<'info, ProgramData>,
    #[account(init,payer=authority,space=8+Market::INIT_SPACE,seeds=[b"market"],bump)]
    pub market: Account<'info, Market>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct Configure<'info> {
    pub admin: Signer<'info>,
    #[account(mut,seeds=[b"market"],bump,constraint=market.policy.admin==admin.key() @ MarketError::Authority)]
    pub market: Account<'info, Market>,
}

#[derive(Accounts)]
pub struct Coin<'info> {
    /// CHECK: Core discriminator and membership checked at admission and sale.
    #[account(mut,owner=mpl_core::ID)]
    pub asset: UncheckedAccount<'info>,
    /// CHECK: Must match the membership embedded in the asset.
    #[account(owner=mpl_core::ID)]
    pub collection: Option<UncheckedAccount<'info>>,
    /// CHECK: Fixed executable used for asset transfers.
    #[account(address=mpl_core::ID,executable)]
    pub core_program: UncheckedAccount<'info>,
}
#[derive(Accounts)]
pub struct Currency<'info> {
    pub mint: Option<InterfaceAccount<'info, Mint>>,
    pub token_program: Option<Interface<'info, TokenInterface>>,
}
#[derive(Accounts)]
pub struct List<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,
    #[account(seeds=[b"market"],bump)]
    pub market: Account<'info, Market>,
    pub coin: Coin<'info>,
    #[account(init,payer=seller,space=8+Listing::INIT_SPACE,seeds=[b"listing",coin.asset.key().as_ref()],bump)]
    pub listing: Account<'info, Listing>,
    pub currency: Currency<'info>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct Reprice<'info> {
    pub seller: Signer<'info>,
    #[account(seeds=[b"market"],bump)]
    pub market: Account<'info, Market>,
    #[account(mut,has_one=seller)]
    pub listing: Account<'info, Listing>,
}
#[derive(Accounts)]
pub struct WithdrawListing<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,
    /// CHECK: Original seller receives asset and listing rent.
    #[account(mut)]
    pub seller: UncheckedAccount<'info>,
    pub coin: Coin<'info>,
    #[account(mut,has_one=seller,close=seller,seeds=[b"listing",coin.asset.key().as_ref()],bump)]
    pub listing: Account<'info, Listing>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct Buy<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    /// CHECK: Bound to the listing, receives rent.
    #[account(mut)]
    pub seller: UncheckedAccount<'info>,
    #[account(seeds=[b"market"],bump)]
    pub market: Account<'info, Market>,
    pub coin: Coin<'info>,
    #[account(mut,has_one=seller,close=seller,seeds=[b"listing",coin.asset.key().as_ref()],bump)]
    pub listing: Account<'info, Listing>,
    pub currency: Currency<'info>,
    #[account(mut)]
    pub source_token: Option<InterfaceAccount<'info, TokenAccount>>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
#[instruction(nonce:u64)]
pub struct MakeOffer<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(seeds=[b"market"],bump)]
    pub market: Account<'info, Market>,
    /// CHECK: Core type checked against item / collection scope.
    #[account(owner=mpl_core::ID)]
    pub target: UncheckedAccount<'info>,
    #[account(init,payer=buyer,space=8+Offer::INIT_SPACE,seeds=[b"offer",buyer.key().as_ref(),&nonce.to_le_bytes()],bump)]
    pub offer: Account<'info, Offer>,
    pub funds: OfferFunds<'info>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct OfferFunds<'info> {
    pub currency: Currency<'info>,
    #[account(mut)]
    pub buyer_token: Option<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub vault: Option<InterfaceAccount<'info, TokenAccount>>,
}
#[derive(Accounts)]
pub struct WithdrawOffer<'info> {
    pub caller: Signer<'info>,
    /// CHECK: Refund and rent always return to the original bidder.
    #[account(mut)]
    pub buyer: UncheckedAccount<'info>,
    #[account(mut,has_one=buyer,close=buyer,seeds=[b"offer",buyer.key().as_ref(),&offer.nonce.to_le_bytes()],bump)]
    pub offer: Account<'info, Offer>,
    pub funds: OfferFunds<'info>,
}
#[derive(Accounts)]
pub struct Accept<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,
    /// CHECK: Original buyer receives NFT, surplus and rent.
    #[account(mut)]
    pub buyer: UncheckedAccount<'info>,
    #[account(seeds=[b"market"],bump)]
    pub market: Account<'info, Market>,
    pub coin: Coin<'info>,
    #[account(mut,has_one=buyer,close=buyer,seeds=[b"offer",buyer.key().as_ref(),&offer.nonce.to_le_bytes()],bump)]
    pub offer: Account<'info, Offer>,
    pub funds: OfferFunds<'info>,
    pub system_program: Program<'info, System>,
}
