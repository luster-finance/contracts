use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};
use mpl_core::instructions::{CreateCollectionV2CpiBuilder, CreateV2CpiBuilder};
use orao_solana_vrf::{self as vrf, state::RandomnessV2};
use payments::PaidConfig;
use solana_sha256_hasher::hashv;

mod custody;
pub mod ecvrf;
use ecvrf::*;
pub mod magic;
use magic::*;
pub mod events;
pub mod machine;
pub mod machine_accounts;
mod registry;
mod selection;
mod settlement;
mod tickets;
use machine::Policy;
use machine_accounts::*;

declare_id!("23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf");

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

    /// Close ORAO and MagicBlock admissions for the fixed pool, keeping its existing reservations.
    pub fn close_fixed_oracle_requests(ctx: Context<CloseFixedOracleRequests>) -> Result<()> {
        ctx.accounts.pool.to_account_info().try_borrow_mut_data()?[Pool::ORACLE_CUTOFF_OFFSET] = 1;
        Ok(())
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

    pub fn request_magic(
        ctx: Context<RequestMagic>,
        pool_key: Pubkey,
        request_id: [u8; 16],
        quote: Vec<u8>,
    ) -> Result<()> {
        magic::request(ctx, pool_key, request_id, quote)
    }
    pub fn record_magic(ctx: Context<RecordMagic>, output: [u8; 32], seed: [u8; 32]) -> Result<()> {
        magic::record(ctx, output, seed)
    }
    pub fn settle_magic(ctx: Context<SettleMagic>) -> Result<()> {
        magic::settle(ctx)
    }
    pub fn fulfill_magic_ticket(ctx: Context<FulfillMagicTicket>) -> Result<()> {
        magic::fulfill(ctx)
    }
    pub fn refund_magic(ctx: Context<RefundMagic>) -> Result<()> {
        magic::refund(ctx)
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
    pub fn request_ticket(
        ctx: Context<RequestTicket>,
        request_id: [u8; 16],
        quote: Vec<u8>,
    ) -> Result<()> {
        tickets::request(ctx, request_id, quote)
    }
    pub fn fulfill_ticket(ctx: Context<FulfillTicket>) -> Result<()> {
        tickets::fulfill(ctx)
    }
    pub fn refund_ticket(ctx: Context<RefundTicket>) -> Result<()> {
        tickets::refund(ctx)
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
            .name("Luster Demo Edition".into())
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

    /// Payment, queue reservation and creation of a fresh ORAO request are atomic.
    pub fn request(
        ctx: Context<Request>,
        request_id: [u8; 16],
        quote: Option<Vec<u8>>,
    ) -> Result<()> {
        let a = ctx.accounts;
        require!(a.pool.seeded == SIZE, InventoryError::PoolNotSealed);
        require!(a.pool.queue.len() < SIZE as usize, InventoryError::SoldOut);
        if let Some(bytes) = quote {
            let config = a
                .config
                .as_ref()
                .ok_or(InventoryError::MissingPaidAccount)?;
            let treasury = a
                .payment_treasury
                .as_ref()
                .ok_or(InventoryError::MissingPaidAccount)?;
            require_keys_eq!(config.treasury, treasury.key());
            let price = payments::validate_quote(
                &bytes,
                crate::ID,
                a.buyer.key(),
                request_id,
                config,
                &a.instructions,
            )?;
            payments::pay(
                &a.buyer,
                treasury,
                &a.system_program,
                a.payment_mint.as_deref(),
                a.buyer_token.as_deref(),
                a.treasury_token.as_deref_mut(),
                a.token_program.as_ref(),
                &price,
            )?;
            a.receipt.payment_mint = price.mint;
            a.receipt.amount = price.amount;
        }
        let seed = hashv(&[
            b"luster-inventory/request",
            &a.pool.root,
            a.receipt.key().as_ref(),
        ])
        .to_bytes();
        vrf::cpi::request_v2(
            CpiContext::new(
                a.vrf_program.key(),
                vrf::cpi::accounts::RequestV2 {
                    payer: a.buyer.to_account_info(),
                    network_state: a.network.to_account_info(),
                    treasury: a.oracle_treasury.to_account_info(),
                    request: a.randomness.to_account_info(),
                    system_program: a.system_program.to_account_info(),
                },
            ),
            seed,
        )?;
        a.receipt.buyer = a.buyer.key();
        a.receipt.request_id = request_id;
        a.receipt.sequence = a.pool.queue.len() as u8;
        a.receipt.seed = seed;
        a.receipt.root = a.pool.root;
        a.receipt.randomness = a.randomness.key();
        a.pool.queue.push(a.receipt.key());
        Ok(())
    }

    /// Any payer can settle the head, even if the buyer is offline.
    pub fn settle(ctx: Context<Settle>) -> Result<()> {
        let a = ctx.accounts;
        a.pool.check_head(a.receipt.key())?;
        let proof = a
            .randomness
            .fulfilled()
            .ok_or(InventoryError::OraclePending)?;
        require!(
            proof.seed == a.receipt.seed && proof.client == a.receipt.buyer,
            InventoryError::WrongProof
        );
        let serial = selection::fixed_serial(&proof.randomness, a.pool.available)?;
        let expected = Pubkey::find_program_address(&[b"coin", &[serial]], &crate::ID).0;
        require_keys_eq!(expected, a.asset.key(), InventoryError::WrongAsset);
        a.release_prize(ctx.bumps.pool)?;
        a.pool.record_settlement(&mut a.receipt, serial);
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

impl Pool {
    // Store the cutoff after the full original allocation so old receipts and readers share the layout.
    const ORACLE_CUTOFF_OFFSET: usize = 8 + Self::INIT_SPACE;

    fn oracle_requests_closed(info: &AccountInfo<'_>) -> Result<bool> {
        Ok(info.try_borrow_data()?.get(Self::ORACLE_CUTOFF_OFFSET) == Some(&1))
    }
}

#[account]
#[derive(InitSpace)]
pub struct Receipt {
    pub buyer: Pubkey,
    pub request_id: [u8; 16],
    pub sequence: u8,
    pub seed: [u8; 32],
    pub root: [u8; 32],
    pub randomness: Pubkey,
    pub before: u128,
    pub serial: u8,
    pub payment_mint: Pubkey,
    pub amount: u64,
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

#[derive(Accounts)]
pub struct CloseFixedOracleRequests<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        mut, seeds = [b"pool"], bump, has_one = admin,
        realloc = pool.to_account_info().data_len().max(Pool::ORACLE_CUTOFF_OFFSET + 1),
        realloc::payer = admin,
        realloc::zero = true,
    )]
    pub pool: Box<Account<'info, Pool>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(request_id:[u8;16])]
pub struct Request<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(
        mut, seeds = [b"pool"], bump,
        constraint = !Pool::oracle_requests_closed(&pool.to_account_info())? @ InventoryError::Paused,
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(init,payer=buyer,seeds=[b"request",buyer.key().as_ref(),&request_id],bump,space=8+Receipt::INIT_SPACE)]
    pub receipt: Box<Account<'info, Receipt>>,
    /// CHECK: ORAO request_v2 validates and initializes the canonical fresh PDA in this transaction.
    #[account(mut)]
    pub randomness: UncheckedAccount<'info>,
    /// CHECK: ORAO validates its config PDA.
    #[account(mut)]
    pub network: UncheckedAccount<'info>,
    /// CHECK: ORAO validates its configured treasury.
    #[account(mut)]
    pub oracle_treasury: UncheckedAccount<'info>,
    /// CHECK: Pinned ORAO executable.
    #[account(address=vrf::ID, executable)]
    pub vrf_program: UncheckedAccount<'info>,
    /// CHECK: Native Ed25519 verification for paid quotes.
    #[account(address=solana_sdk_ids::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    #[account(seeds=[b"paid-config"], bump, seeds::program=payments::ID)]
    pub config: Option<Box<Account<'info, PaidConfig>>>,
    /// CHECK: Validated against paid config in request.
    #[account(mut)]
    pub payment_treasury: Option<UncheckedAccount<'info>>,
    pub payment_mint: Option<Box<InterfaceAccount<'info, Mint>>>,
    #[account(mut)]
    pub buyer_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(mut)]
    pub treasury_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    pub token_program: Option<Interface<'info, TokenInterface>>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds=[b"pool"], bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one=buyer, has_one=randomness)]
    pub receipt: Box<Account<'info, Receipt>>,
    /// CHECK: Fixed winner recorded before the oracle request.
    pub buyer: UncheckedAccount<'info>,
    pub randomness: Box<Account<'info, RandomnessV2>>,
    /// CHECK: Derived from the selected serial in settle.
    #[account(mut)]
    pub asset: UncheckedAccount<'info>,
    /// CHECK: Canonical inventory collection, validated by Core.
    #[account(seeds=[b"collection"], bump)]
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
    #[msg("Paid request is missing accounts")]
    MissingPaidAccount,
    #[msg("Only the oldest unsettled request may transfer")]
    WaitForHead,
    #[msg("ORAO has not fulfilled the request")]
    OraclePending,
    #[msg("Oracle data does not match the request")]
    WrongProof,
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
}
