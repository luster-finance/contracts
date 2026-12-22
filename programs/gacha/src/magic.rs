use crate::{
    events::*,
    machine::{Machine, Prize, Ticket, TicketState},
    machine_accounts::*,
    selection, tickets, InventoryError, Pool, SIZE,
};
use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};
use ephemeral_vrf_sdk::{
    anchor::{vrf, vrf_callback},
    consts::program_identity_pubkey,
    instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
    types::SerializableAccountMeta,
};
use payments::PaidConfig;
use solana_sha256_hasher::hashv;

const REQUEST_IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);
const FIXED_TIMEOUT_SLOTS: u64 = 96;

#[account]
#[derive(InitSpace)]
pub struct MagicResult {
    pub receipt: Pubkey,
    pub queue: Pubkey,
    pub seed: [u8; 32],
    pub root: [u8; 32],
    pub deadline_slot: u64,
    pub accepted_slot: Option<u64>,
    pub selection_inventory: Option<u128>,
    pub output: [u8; 32],
}

impl MagicResult {
    fn record_output(&mut self, slot: u64, seed: [u8; 32], output: [u8; 32]) -> Result<bool> {
        require!(self.seed == seed, InventoryError::WrongProof);
        // Acknowledge late delivery so the queue removes the request and pays its oracle.
        if slot >= self.deadline_slot {
            return Ok(false);
        }
        require!(self.accepted_slot.is_none(), InventoryError::InvalidState);
        self.accepted_slot = Some(slot);
        self.output = output;
        Ok(true)
    }
}

#[vrf]
#[derive(Accounts)]
#[instruction(pool_key: Pubkey, request_id: [u8;16])]
pub struct RequestMagic<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(init,payer=buyer,seeds=[b"ticket",pool_key.as_ref(),buyer.key().as_ref(),&request_id],bump,space=8+Ticket::INIT_SPACE)]
    pub receipt: Box<Account<'info, Ticket>>,
    #[account(init,payer=buyer,seeds=[b"magic-result",receipt.key().as_ref()],bump,space=8+MagicResult::INIT_SPACE)]
    pub randomness: Box<Account<'info, MagicResult>>,
    /// CHECK: The quote signer selects this queue. The VRF program checks its data during admission.
    #[account(mut,owner=ephemeral_vrf_sdk::consts::VRF_PROGRAM_ID)]
    pub oracle_queue: UncheckedAccount<'info>,
    /// CHECK: Native Ed25519 instruction.
    #[account(address=solana_sdk_ids::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
    #[account(mut, seeds=[b"pool"], bump)]
    pub inventory: Option<Box<Account<'info, Pool>>>,
    #[account(seeds=[b"paid-config"], bump, seeds::program=payments::ID)]
    pub config: Option<Box<Account<'info, PaidConfig>>>,
    #[account(mut)]
    pub machine: Option<Box<Account<'info, Machine>>>,
    pub payment_mint: Option<Box<InterfaceAccount<'info, Mint>>>,
    #[account(mut)]
    pub buyer_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(mut)]
    pub escrow_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    pub token_program: Option<Interface<'info, TokenInterface>>,
    pub previous_result: Option<Box<Account<'info, MagicResult>>>,
}

pub fn request(
    ctx: Context<RequestMagic>,
    pool_key: Pubkey,
    request_id: [u8; 16],
    quote: Vec<u8>,
) -> Result<()> {
    let a = ctx.accounts;
    let t = &mut a.receipt;
    let id = t.key();
    let result = a.randomness.key();
    let buyer = a.buyer.key();
    let queue = a.oracle_queue.key();
    let (signer, treasury, timeout, version, price, root, mint, decimals) =
        match (&mut a.inventory, &a.config, &mut a.machine) {
            (Some(p), Some(c), None) => {
                require_keys_eq!(p.key(), pool_key);
                require!(
                    !Pool::oracle_requests_closed(&p.to_account_info())?,
                    InventoryError::Paused
                );
                require!(p.seeded == SIZE, InventoryError::PoolNotSealed);
                require!(p.queue.len() < usize::from(SIZE), InventoryError::SoldOut);
                let pending = &p.queue[usize::from(p.settled)..];
                require!(
                    pending.last().copied() == a.previous_result.as_ref().map(|r| r.receipt),
                    InventoryError::WaitForHead
                );
                t.available_before[0] = p.available;
                p.queue.push(id);
                (
                    c.quote_signer,
                    c.treasury,
                    FIXED_TIMEOUT_SLOTS,
                    0,
                    0,
                    p.root,
                    Pubkey::default(),
                    0,
                )
            }
            (None, None, Some(p)) => {
                require_keys_eq!(p.key(), pool_key);
                p.unlocked()?;
                require!(!p.paused, InventoryError::Paused);
                require!(p.available.iter().any(|m| *m != 0), InventoryError::Empty);
                t.available_before = p.available;
                t.weights = p.policy.weights;
                p.pending = Some(id);
                (
                    p.quote_signer,
                    p.treasury,
                    p.policy.timeout_slots,
                    p.version,
                    p.price,
                    [0; 32],
                    p.currency_mint,
                    p.decimals,
                )
            }
            _ => return err!(InventoryError::InvalidPolicy),
        };
    let seed = hashv(&[
        b"luster/magic-request",
        pool_key.as_ref(),
        id.as_ref(),
        queue.as_ref(),
        treasury.as_ref(),
        &root,
        &version.to_le_bytes(),
        &timeout.to_le_bytes(),
        mint.as_ref(),
        &[decimals],
        &price.to_le_bytes(),
    ])
    .to_bytes();
    let q = payments::validate_quote(
        &quote,
        crate::ID,
        buyer,
        seed[..16].try_into().unwrap(),
        &PaidConfig {
            admin: signer,
            quote_signer: signer,
            treasury: id,
        },
        &a.instructions,
    )?;
    if a.machine.is_some() && q.mint == mint {
        require!(q.amount == price, InventoryError::InvalidPayment);
    }
    if let Some(m) = &a.payment_mint {
        require!(
            m.to_account_info().data_len() == 82
                && a.buyer_token.as_ref().is_some_and(|x| x.owner == buyer)
                && a.escrow_token.as_ref().is_some_and(|x| x.owner == id
                    && x.delegate.is_none()
                    && x.close_authority.is_none()),
            InventoryError::InvalidPayment
        );
    }
    payments::pay(
        &a.buyer,
        &t.to_account_info(),
        &a.system_program,
        a.payment_mint.as_deref(),
        a.buyer_token.as_deref(),
        a.escrow_token.as_deref_mut(),
        a.token_program.as_ref(),
        &q,
    )?;
    let deadline_slot = Clock::get()?
        .slot
        .checked_add(timeout)
        .ok_or(InventoryError::Overflow)?;
    t.buyer = buyer;
    t.pool = pool_key;
    t.request_id = request_id;
    t.bump = ctx.bumps.receipt;
    t.seed = seed;
    t.randomness = result;
    t.odds_version = version;
    t.deadline_slot = deadline_slot;
    t.amount = q.amount;
    t.payment_mint = q.mint;
    t.treasury = treasury;
    t.state = TicketState::Pending;
    a.randomness.set_inner(MagicResult {
        receipt: id,
        queue,
        seed,
        root,
        deadline_slot,
        accepted_slot: None,
        selection_inventory: None,
        output: [0; 32],
    });
    let ix = create_request_randomness_ix_const(
        RequestRandomnessParams {
            payer: buyer,
            oracle_queue: queue,
            callback_program_id: crate::ID,
            callback_discriminator: crate::instruction::RecordMagic::DISCRIMINATOR.to_vec(),
            caller_seed: seed,
            accounts_metas: Some(vec![SerializableAccountMeta {
                pubkey: result,
                is_signer: false,
                is_writable: true,
            }]),
            callback_args: Some(seed.to_vec()),
        },
        REQUEST_IDENTITY,
    );
    let available = t.available_before;
    let weights = t.weights;
    a.invoke_signed_vrf(&a.buyer.to_account_info(), &ix)?;
    emit!(DrawRequested {
        pool: pool_key,
        receipt: id,
        buyer,
        request_id,
        seed,
        randomness: result,
        version,
        payment_mint: q.mint,
        amount: q.amount,
        ticket_price: price,
        deadline_slot
    });
    emit!(MagicBound {
        pool: pool_key,
        receipt: id,
        queue,
        root,
        available,
        weights
    });
    Ok(())
}

#[vrf_callback]
#[derive(Accounts)]
pub struct RecordMagic<'info> {
    #[account(mut)]
    pub randomness: Account<'info, MagicResult>,
}

pub fn record(ctx: Context<RecordMagic>, output: [u8; 32], seed: [u8; 32]) -> Result<()> {
    let r = &mut ctx.accounts.randomness;
    let accepted = r.record_output(Clock::get()?.slot, seed, output)?;
    emit!(MagicDelivery {
        randomness: r.key(),
        receipt: r.receipt,
        output,
        accepted
    });
    Ok(())
}

#[derive(Accounts)]
pub struct SettleMagic<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut,seeds=[b"pool"],bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut,has_one=pool,has_one=buyer,has_one=randomness)]
    pub receipt: Box<Account<'info, Ticket>>,
    #[account(mut,has_one=receipt)]
    pub randomness: Account<'info, MagicResult>,
    /// CHECK: Bound to ticket buyer.
    pub buyer: UncheckedAccount<'info>,
    /// CHECK: Canonical selected serial, checked during settlement.
    #[account(mut, owner=mpl_core::ID)]
    pub asset: UncheckedAccount<'info>,
    /// CHECK: Pinned Core executable.
    #[account(address=mpl_core::ID, executable)]
    pub core_program: UncheckedAccount<'info>,
    /// CHECK: Canonical inventory collection.
    #[account(seeds=[b"collection"], bump, owner=mpl_core::ID)]
    pub collection: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}
pub fn settle(ctx: Context<SettleMagic>) -> Result<()> {
    let a = ctx.accounts;
    let t = &mut a.receipt;
    a.pool.check_head(t.key())?;
    require!(
        t.state == TicketState::Pending && a.randomness.accepted_slot.is_some(),
        InventoryError::InvalidState
    );
    let serial = selection::fixed_serial(&a.randomness.output, a.pool.available)?;
    require_keys_eq!(
        a.asset.key(),
        Pubkey::find_program_address(&[b"coin", &[serial]], &crate::ID).0,
        InventoryError::WrongAsset
    );
    CoreAsset {
        asset: a.asset.clone(),
        core_program: a.core_program.clone(),
        collection: Some(a.collection.clone()),
    }
    .transfer(
        &a.payer,
        &a.pool.to_account_info(),
        &a.buyer,
        &a.system_program,
        &[&[b"pool", &[ctx.bumps.pool]]],
    )?;
    t.position = serial;
    t.asset = a.asset.key();
    t.state = TicketState::Won;
    let before = a.pool.available;
    a.randomness.selection_inventory = Some(before);
    a.pool.take_serial(serial);
    emit!(MagicFixedSettled {
        pool: a.pool.key(),
        receipt: t.key(),
        asset: t.asset,
        before,
        serial
    });
    Ok(())
}

#[derive(Accounts)]
pub struct FulfillMagicTicket<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Machine>>,
    #[account(mut,has_one=pool,has_one=buyer,has_one=randomness)]
    pub receipt: Box<Account<'info, Ticket>>,
    #[account(has_one=receipt)]
    pub randomness: Account<'info, MagicResult>,
    /// CHECK: Ticket recipient.
    pub buyer: UncheckedAccount<'info>,
    #[account(mut,has_one=pool,has_one=rent_payer,close=rent_payer)]
    pub prize: Account<'info, Prize>,
    /// CHECK: Original prize account rent sponsor.
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,
    pub core: CoreAsset<'info>,
    pub system_program: Program<'info, System>,
}
pub fn fulfill(ctx: Context<FulfillMagicTicket>) -> Result<()> {
    let a = ctx.accounts;
    let t = &mut a.receipt;
    require!(
        a.pool.pending == Some(t.key())
            && t.state == TicketState::Pending
            && a.randomness.accepted_slot.is_some(),
        InventoryError::InvalidState
    );
    let position =
        selection::weighted_position(&a.randomness.output, &t.weights, &t.available_before)?;
    tickets::deliver(
        &mut a.pool,
        t,
        &a.prize,
        &a.core,
        &a.payer,
        &a.buyer,
        &a.system_program,
        position,
    )
}

#[derive(Accounts)]
pub struct RefundMagic<'info> {
    #[account(mut,has_one=randomness)]
    pub receipt: Box<Account<'info, Ticket>>,
    #[account(has_one=receipt)]
    pub randomness: Account<'info, MagicResult>,
    #[account(mut,seeds=[b"pool"],bump)]
    pub inventory: Option<Box<Account<'info, Pool>>>,
    #[account(mut)]
    pub machine: Option<Box<Account<'info, Machine>>>,
}
pub fn refund(ctx: Context<RefundMagic>) -> Result<()> {
    let a = ctx.accounts;
    let t = &mut a.receipt;
    require!(
        Clock::get()?.slot >= t.deadline_slot
            && a.randomness.accepted_slot.is_none()
            && t.state == TicketState::Pending,
        InventoryError::InvalidState
    );
    match (&mut a.inventory, &mut a.machine) {
        (Some(p), None) => {
            require_keys_eq!(p.key(), t.pool);
            let i = p
                .queue
                .iter()
                .position(|key| *key == t.key())
                .ok_or(InventoryError::InvalidState)?;
            require!(i >= usize::from(p.settled), InventoryError::InvalidState);
            p.queue.remove(i);
        }
        (None, Some(p)) => {
            require_keys_eq!(p.key(), t.pool);
            require!(p.pending == Some(t.key()), InventoryError::InvalidState);
            p.pending = None;
        }
        _ => return err!(InventoryError::InvalidState),
    }
    t.state = TicketState::Refunded;
    emit!(DrawRefunded {
        pool: t.pool,
        receipt: t.key(),
        buyer: t.buyer,
        seed: t.seed,
        randomness: t.randomness,
        payment_mint: t.payment_mint,
        amount: t.amount,
        deadline_slot: t.deadline_slot
    });
    Ok(())
}

#[event]
pub struct MagicBound {
    pub pool: Pubkey,
    pub receipt: Pubkey,
    pub queue: Pubkey,
    pub root: [u8; 32],
    pub available: [u128; 4],
    pub weights: [u32; 4],
}
#[event]
pub struct MagicDelivery {
    pub randomness: Pubkey,
    pub receipt: Pubkey,
    pub output: [u8; 32],
    pub accepted: bool,
}
#[event]
pub struct MagicFixedSettled {
    pub pool: Pubkey,
    pub receipt: Pubkey,
    pub asset: Pubkey,
    pub before: u128,
    pub serial: u8,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn results_are_bound_to_the_seed_and_only_accepted_once_before_expiry() {
        let init = || MagicResult {
            receipt: Pubkey::new_unique(),
            queue: Pubkey::new_unique(),
            seed: [3; 32],
            root: [0; 32],
            deadline_slot: 8,
            accepted_slot: None,
            selection_inventory: None,
            output: [0; 32],
        };
        let mut r = init();
        assert!(r.record_output(6, [1; 32], [9; 32]).is_err());
        assert!(r.record_output(6, [3; 32], [0; 32]).unwrap());
        assert!(r.record_output(7, [3; 32], [9; 32]).is_err());
        assert!(!r.record_output(8, [3; 32], [9; 32]).unwrap());
        assert_eq!((r.accepted_slot, r.output), (Some(6), [0; 32]));
        let mut expired = init();
        assert!(!expired.record_output(8, [3; 32], [9; 32]).unwrap());
        assert_eq!(expired.accepted_slot, None);
    }
}
