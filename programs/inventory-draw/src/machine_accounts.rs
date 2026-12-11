use crate::{machine::*, program};
use anchor_lang::prelude::*;
use anchor_spl::{
    token,
    token_interface::{Mint, TokenAccount, TokenInterface},
};
use orao_solana_vrf::{self as vrf, state::RandomnessV2};

#[derive(Accounts)]
#[instruction(pool_id: u64)]
pub struct CreateMachine<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub authority: Signer<'info>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, program::InventoryDraw>,
    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()))]
    pub program_data: Account<'info, ProgramData>,
    #[account(init, payer=payer, space=8+Machine::INIT_SPACE, seeds=[b"machine", pool_id.to_le_bytes().as_ref()], bump)]
    pub pool: Box<Account<'info, Machine>>,
    #[account(constraint = currency_mint.decimals == 6 @ MachineError::InvalidPayment)]
    pub currency_mint: Account<'info, token::Mint>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ManageMachine<'info> {
    pub admin: Signer<'info>,
    #[account(mut, has_one=admin)]
    pub pool: Box<Account<'info, Machine>>,
}

// Core is the sole NFT CPI target. It verifies membership and authorizes each transfer.
#[derive(Accounts)]
pub struct CoreAsset<'info> {
    /// CHECK: Registration checks Core's base layout and authority. Transfers enforce Core ownership.
    #[account(mut, owner=mpl_core::ID)]
    pub asset: UncheckedAccount<'info>,
    /// CHECK: Pinned Core executable.
    #[account(address=mpl_core::ID, executable)]
    pub core_program: UncheckedAccount<'info>,
    /// CHECK: Membership checked against Core asset data by this program and by Core.
    #[account(owner=mpl_core::ID)]
    pub collection: Option<UncheckedAccount<'info>>,
}

#[derive(Accounts)]
#[instruction(tier:u8, position:u8)]
pub struct RegisterPrize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub admin: Signer<'info>,
    #[account(mut, has_one=admin)]
    pub pool: Box<Account<'info, Machine>>,
    #[account(init,payer=payer,space=8+Prize::INIT_SPACE,seeds=[b"prize",pool.key().as_ref(), &[tier], &[position]],bump)]
    pub prize: Account<'info, Prize>,
    pub core: CoreAsset<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RemovePrize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub admin: Signer<'info>,
    #[account(mut, has_one=admin)]
    pub pool: Box<Account<'info, Machine>>,
    #[account(mut, has_one=pool, has_one=rent_payer, close=rent_payer)]
    pub prize: Account<'info, Prize>,
    /// CHECK: Original slot rent sponsor.
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,
    pub core: CoreAsset<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(request_id:[u8;16])]
pub struct RequestTicket<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Machine>>,
    #[account(init,payer=buyer,space=8+Ticket::INIT_SPACE,seeds=[b"ticket",pool.key().as_ref(),buyer.key().as_ref(),&request_id],bump)]
    pub receipt: Box<Account<'info, Ticket>>,
    /// CHECK: ORAO checks and initializes the fresh PDA.
    #[account(mut)]
    pub randomness: UncheckedAccount<'info>,
    /// CHECK: ORAO validates its network configuration.
    #[account(mut)]
    pub network: UncheckedAccount<'info>,
    /// CHECK: ORAO validates its configured request fee recipient.
    #[account(mut)]
    pub oracle_treasury: UncheckedAccount<'info>,
    /// CHECK: Pinned ORAO executable.
    #[account(address=vrf::ID, executable)]
    pub vrf_program: UncheckedAccount<'info>,
    /// CHECK: Ed25519 instruction sysvar.
    #[account(address=solana_sdk_ids::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    pub payment_mint: Option<Box<InterfaceAccount<'info, Mint>>>,
    #[account(mut)]
    pub buyer_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(mut)]
    pub escrow_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    pub token_program: Option<Interface<'info, TokenInterface>>,
}

#[derive(Accounts)]
pub struct FulfillTicket<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Machine>>,
    #[account(mut, has_one=pool, has_one=buyer, has_one=randomness)]
    pub receipt: Box<Account<'info, Ticket>>,
    /// CHECK: Recorded winner.
    pub buyer: UncheckedAccount<'info>,
    pub randomness: Box<Account<'info, RandomnessV2>>,
    #[account(mut,has_one=pool,has_one=rent_payer,close=rent_payer)]
    pub prize: Account<'info, Prize>,
    /// CHECK: Original slot rent sponsor.
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,
    pub core: CoreAsset<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RefundTicket<'info> {
    #[account(mut)]
    pub pool: Box<Account<'info, Machine>>,
    #[account(mut, has_one=pool, has_one=randomness)]
    pub receipt: Box<Account<'info, Ticket>>,
    pub randomness: Box<Account<'info, RandomnessV2>>,
}

#[derive(Accounts)]
pub struct ClaimPayment<'info> {
    /// CHECK: The ticket binds the pool address. Both inventory types are owned by Inventory.
    #[account(owner=crate::ID)]
    pub pool: UncheckedAccount<'info>,
    #[account(mut,has_one=pool,has_one=buyer)]
    pub receipt: Box<Account<'info, Ticket>>,
    /// CHECK: Buyer receives escrow ATA rent.
    #[account(mut)]
    pub buyer: UncheckedAccount<'info>,
    /// CHECK: Must equal recorded buyer or proceeds wallet.
    #[account(mut)]
    pub recipient: UncheckedAccount<'info>,
    pub payment_mint: Option<Box<InterfaceAccount<'info, Mint>>>,
    #[account(mut)]
    pub escrow_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(mut)]
    pub recipient_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    pub token_program: Option<Interface<'info, TokenInterface>>,
}

#[derive(Accounts)]
#[instruction(position:u8)]
pub struct Buyback<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Machine>>,
    #[account(mut,has_one=pool,has_one=buyer)]
    pub receipt: Box<Account<'info, Ticket>>,
    #[account(init,payer=buyer,space=8+Prize::INIT_SPACE,seeds=[b"prize",pool.key().as_ref(), &[receipt.tier], &[position]],bump)]
    pub prize: Account<'info, Prize>,
    pub core: CoreAsset<'info>,
    pub system_program: Program<'info, System>,
    pub payout: CurrencyTransfer<'info>,
    /// CHECK: Ed25519 verification of the fixed-price buyback offer.
    #[account(address=solana_sdk_ids::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct CurrencyTransfer<'info> {
    pub currency_mint: Account<'info, token::Mint>,
    #[account(mut)]
    pub vault: Account<'info, token::TokenAccount>,
    #[account(mut)]
    pub destination: Account<'info, token::TokenAccount>,
    pub token_program: Program<'info, token::Token>,
}

#[derive(Accounts)]
pub struct WithdrawTreasury<'info> {
    pub admin: Signer<'info>,
    #[account(has_one=admin)]
    pub pool: Box<Account<'info, Machine>>,
    pub payout: CurrencyTransfer<'info>,
}
