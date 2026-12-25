use anchor_lang::prelude::*;
use mpl_core::instructions::{CreateCollectionV2CpiBuilder, CreateV2CpiBuilder};
use solana_sha256_hasher::hashv;

#[cfg(feature = "event-cpi")]
mod close_ticket;
mod custody;
#[cfg(feature = "event-cpi")]
use close_ticket::*;
pub mod ecvrf;
use ecvrf::*;
pub mod events;
pub mod machine;
pub mod machine_accounts;
mod registry;
mod selection;
mod settlement;
mod tickets;
use machine::Policy;
use machine_accounts::*;

declare_id!("GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6");

pub const SIZE: u8 = 100;
const METADATA: &str = "https://testnet.luster.finance/inventory";
const FULL: u128 = (1u128 << SIZE) - 1;

#[program]
pub mod gacha {
    use super::*;

    pub fn configure_ecvrf(
        ctx: Context<ConfigureEcvrf>,
        deployment: [u8; 32],
        public_key: [u8; 32],
    ) -> Result<()> {
        ecvrf::configure(ctx, deployment, public_key)
    }

    pub fn request_ecvrf(
        ctx: Context<RequestEcvrf>,
        pool_key: Pubkey,
        request_id: [u8; 16],
        quote: Vec<u8>,
    ) -> Result<()> {
        ecvrf::request(ctx, pool_key, request_id, quote)
    }

    pub fn settle_ecvrf(ctx: Context<SettleEcvrf>, proof: [u8; 80]) -> Result<()> {
        ecvrf::settle(ctx, proof)
    }

    pub fn refund_ecvrf(ctx: Context<RefundEcvrf>) -> Result<()> {
        ecvrf::refund(ctx)
    }

    #[cfg(feature = "event-cpi")]
    pub fn close_ecvrf_ticket(ctx: Context<CloseEcvrfTicket>) -> Result<()> {
        close_ticket::close(ctx)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_machine(
        ctx: Context<CreateMachine>,
        pool_id: u64,
        admin: Pubkey,
        quote_signer: Pubkey,
        treasury: Pubkey,
        price: u64,
        policy: Policy,
    ) -> Result<()> {
        registry::create(ctx, pool_id, admin, quote_signer, treasury, price, policy)
    }
    pub fn update_machine(
        ctx: Context<ManageMachine>,
        admin: Pubkey,
        quote_signer: Pubkey,
        treasury: Pubkey,
        policy: Policy,
        paused: bool,
    ) -> Result<()> {
        registry::update(ctx, admin, quote_signer, treasury, policy, paused)
    }
    pub fn set_ticket_price(ctx: Context<ManageMachine>, price: u64) -> Result<()> {
        registry::set_price(ctx, price)
    }
    pub fn register_prize(
        ctx: Context<RegisterPrize>,
        tier: u8,
        position: u8,
        declared_value: u64,
    ) -> Result<()> {
        registry::register(ctx, tier, position, declared_value)
    }
    pub fn remove_prize(ctx: Context<RemovePrize>) -> Result<()> {
        registry::remove(ctx)
    }
    pub fn claim_payment(ctx: Context<ClaimPayment>) -> Result<()> {
        tickets::claim(ctx)
    }
    pub fn buyback(ctx: Context<Buyback>, position: u8, expires_slot: u64) -> Result<()> {
        tickets::buyback(ctx, position, expires_slot)
    }
    pub fn withdraw_treasury(ctx: Context<WithdrawTreasury>, amount: u64) -> Result<()> {
        tickets::withdraw(ctx, amount)
    }

    pub fn initialize(ctx: Context<Initialize>) -> Result<()> {
        let a = ctx.accounts;
        CreateCollectionV2CpiBuilder::new(&a.core_program)
            .collection(&a.collection)
            .payer(&a.admin)
            .update_authority(Some(&a.pool.to_account_info()))
            .system_program(&a.system_program)
            .name("Luster Coin Pack".into())
            .uri(format!("{METADATA}/collection.json"))
            .invoke_signed(&[&[b"collection", &[ctx.bumps.collection]]])?;
        a.pool.admin = a.admin.key();
        Ok(())
    }

    /// Sequential creation makes the sealed inventory hash independently reproducible.
    pub fn seed(
        ctx: Context<Seed>,
        serial: u8,
        name: String,
        metadata_hash: [u8; 32],
    ) -> Result<()> {
        let a = ctx.accounts;
        require!(
            serial == a.pool.seeded + 1 && serial <= SIZE,
            InventoryError::InvalidSerial
        );
        require!(
            !name.is_empty() && name.len() <= 64,
            InventoryError::InvalidMetadata
        );
        let uri = format!("{METADATA}/{serial:02}.json");
        CreateV2CpiBuilder::new(&a.core_program)
            .asset(&a.asset)
            .collection(Some(&a.collection))
            .authority(Some(&a.pool.to_account_info()))
            .payer(&a.admin)
            .owner(Some(&a.pool.to_account_info()))
            .system_program(&a.system_program)
            .name(name)
            .uri(uri)
            .invoke_signed(&[
                &[b"coin", &[serial], &[ctx.bumps.asset]],
                &[b"pool", &[ctx.bumps.pool]],
            ])?;
        a.pool.root = hashv(&[
            b"luster-inventory/inventory",
            &a.pool.root,
            &[serial],
            a.asset.key.as_ref(),
            &metadata_hash,
        ])
        .to_bytes();
        a.pool.seeded = serial;
        if serial == SIZE {
            a.pool.available = FULL;
        }
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct Pool {
    pub admin: Pubkey,
    pub seeded: u8,
    pub settled: u8,
    pub root: [u8; 32],
    pub available: u128,
    #[max_len(100)]
    pub queue: Vec<Pubkey>,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer=admin, seeds=[b"pool"], bump, space=8+Pool::INIT_SPACE)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: Created by Core, signed by the collection PDA.
    #[account(mut, seeds=[b"collection"], bump)]
    pub collection: UncheckedAccount<'info>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, program::Gacha>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()))]
    pub program_data: Account<'info, ProgramData>,
    /// CHECK: Pinned Core executable.
    #[account(address=mpl_core::ID, executable)]
    pub core_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(serial:u8)]
pub struct Seed<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(mut, seeds=[b"pool"], bump, has_one=admin)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: Unique pre-mint PDA.
    #[account(mut, seeds=[b"coin", &[serial][..]], bump)]
    pub asset: UncheckedAccount<'info>,
    /// CHECK: Core checks the collection authority.
    #[account(mut, seeds=[b"collection"], bump)]
    pub collection: UncheckedAccount<'info>,
    /// CHECK: Pinned Core executable.
    #[account(address=mpl_core::ID, executable)]
    pub core_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[error_code(offset = 7000)]
pub enum InventoryError {
    #[msg("Expected next unminted serial")]
    InvalidSerial,
    #[msg("Invalid coin name")]
    InvalidMetadata,
    #[msg("Inventory seeding is incomplete")]
    PoolNotSealed,
    #[msg("All inventory is reserved")]
    SoldOut,
    #[msg("Only the oldest unsettled request may transfer")]
    WaitForHead = 5,
    #[msg("Oracle data does not match the request")]
    WrongProof = 7,
    #[msg("Incorrect selected asset")]
    WrongAsset,
    #[msg("Invalid configuration, authority, or ticket price")]
    InvalidPolicy,
    #[msg("This pool has a committed draw")]
    DrawInProgress,
    #[msg("The pool is paused")]
    Paused,
    #[msg("There are no available prizes")]
    Empty,
    #[msg("Invalid tier, position, asset, or declared value")]
    InvalidPrize,
    #[msg("Unsafe Core authority, collection, plugin, or custody")]
    UnsafeAsset,
    #[msg("State arithmetic overflow")]
    Overflow,
    #[msg("All unbiased sampling words were rejected")]
    SamplingExhausted,
    #[msg("Oracle or ticket state does not allow this operation")]
    InvalidState,
    #[msg("Payment mint or account is unsupported")]
    InvalidPayment,
    #[msg("Buyback offer unavailable")]
    NoBuyback,
    #[msg("The admission slot hash is unavailable")]
    EntropyUnavailable,
    #[msg("The request ID does not encode the quote expiry")]
    InvalidRequestId,
    #[msg("The quote expires more than one hour from the current chain time")]
    QuoteTtlTooLong,
    #[msg("The ticket is still within its closing grace period")]
    CloseNotReady,
}

#[cfg(kani)]
mod proofs;
