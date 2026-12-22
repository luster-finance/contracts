use crate::{
    events::{DrawRefunded, DrawRequested},
    machine::{Machine, Prize, Ticket, TicketState},
    machine_accounts::*,
    selection, tickets, InventoryError, Pool, SIZE,
};
use anchor_lang::prelude::*;
use anchor_lang::AccountsClose;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};
use payments::PaidConfig;
use solana_curve25519::{
    edwards::{add_edwards, multiply_edwards, PodEdwardsPoint},
    scalar::PodScalar,
};
use solana_ecvrf::{Proof, PublicKey};
use solana_sha256_hasher::hashv;

const FIXED_TIMEOUT: u64 = 96;
const IDENTITY: PodEdwardsPoint = PodEdwardsPoint({
    let mut bytes = [0; 32];
    bytes[0] = 1;
    bytes
});
// RFC 8032 group order minus one. The curve syscall requires a scalar below L.
const ORDER_MINUS_ONE: PodScalar = PodScalar([
    0xec, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10,
]);

fn valid_point(bytes: [u8; 32]) -> bool {
    let point = PodEdwardsPoint(bytes);
    // Adding the identity gives the canonical encoding. [L-1]P + P tests subgroup membership.
    point != IDENTITY
        && add_edwards(&point, &IDENTITY) == Some(point)
        && multiply_edwards(&ORDER_MINUS_ONE, &point)
            .and_then(|multiple| add_edwards(&multiple, &point))
            == Some(IDENTITY)
}

#[cfg(test)]
mod point_tests {
    use super::*;

    include!("../../../tests/fixtures/ecvrf-invalid-points.rs");

    #[test]
    fn rejects_noncanonical_and_mixed_order_points() {
        let canonical = |bytes| {
            let point = PodEdwardsPoint(bytes);
            add_edwards(&point, &IDENTITY) == Some(point)
        };
        let in_subgroup = |bytes| {
            let point = PodEdwardsPoint(bytes);
            multiply_edwards(&ORDER_MINUS_ONE, &point)
                .and_then(|multiple| add_edwards(&multiple, &point))
                == Some(IDENTITY)
        };
        // Each fixture fails exactly one of the two checks.
        assert!(!canonical(NONCANONICAL) && in_subgroup(NONCANONICAL));
        assert!(canonical(MIXED_ORDER) && !in_subgroup(MIXED_ORDER));
        assert!(!valid_point(NONCANONICAL));
        assert!(!valid_point(MIXED_ORDER));
        // The Ed25519 base point, which MIXED_ORDER offsets by an order-8 point.
        let mut base = [0x66; 32];
        base[0] = 0x58;
        assert!(valid_point(base));
    }
}

#[account]
#[derive(InitSpace)]
pub struct EcvrfConfig {
    pub deployment: [u8; 32],
    pub public_key: [u8; 32],
}

#[account]
#[derive(InitSpace)]
pub struct EcvrfRecord {
    pub receipt: Pubkey,
    pub deployment: [u8; 32],
    pub public_key: [u8; 32],
    pub root: [u8; 32],
    pub snapshot: [u8; 32],
    pub quote_digest: [u8; 32],
    pub accepted_slot: u64,
    pub timeout: u64,
    pub pool_mint: Pubkey,
    pub pool_price: u64,
    pub settlement: Option<EcvrfSettlement>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct EcvrfSettlement {
    pub proof: [u8; 80],
    pub output: [u8; 64],
    pub commitment: [u8; 32],
    pub prize: Pubkey,
    pub slot: u64,
}

#[derive(Accounts)]
pub struct ConfigureEcvrf<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init,payer=admin,space=8+EcvrfConfig::INIT_SPACE,seeds=[b"ecvrf-config",pool.key().as_ref()],bump)]
    pub ecvrf_config: Account<'info, EcvrfConfig>,
    /// CHECK: Must match exactly one of the typed pools below.
    pub pool: UncheckedAccount<'info>,
    #[account(seeds=[b"pool"],bump,has_one=admin)]
    pub inventory: Option<Box<Account<'info, Pool>>>,
    #[account(has_one=admin)]
    pub machine: Option<Box<Account<'info, Machine>>>,
    pub system_program: Program<'info, System>,
}

pub fn configure(
    ctx: Context<ConfigureEcvrf>,
    deployment: [u8; 32],
    public_key: [u8; 32],
) -> Result<()> {
    let a = ctx.accounts;
    match (&a.inventory, &a.machine) {
        (Some(pool), None) => {
            require_keys_eq!(pool.key(), a.pool.key(), InventoryError::InvalidPolicy)
        }
        (None, Some(pool)) => {
            require_keys_eq!(pool.key(), a.pool.key(), InventoryError::InvalidPolicy)
        }
        _ => return err!(InventoryError::InvalidPolicy),
    }
    require!(
        deployment != [0; 32] && valid_point(public_key),
        InventoryError::InvalidPolicy
    );
    emit!(EcvrfConfigured {
        pool: a.pool.key(),
        deployment,
        public_key,
    });
    a.ecvrf_config.set_inner(EcvrfConfig {
        deployment,
        public_key,
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(pool_key: Pubkey, request_id: [u8; 16])]
pub struct RequestEcvrf<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(init,payer=buyer,seeds=[b"ticket",pool_key.as_ref(),buyer.key().as_ref(),&request_id],bump,space=8+Ticket::INIT_SPACE)]
    pub receipt: Box<Account<'info, Ticket>>,
    #[account(init,payer=buyer,seeds=[b"ecvrf-record",receipt.key().as_ref()],bump,space=8+EcvrfRecord::INIT_SPACE)]
    pub record: Box<Account<'info, EcvrfRecord>>,
    #[account(seeds=[b"ecvrf-config",pool_key.as_ref()],bump)]
    pub ecvrf_config: Account<'info, EcvrfConfig>,
    /// CHECK: Native Ed25519 instruction verified by Payments.
    #[account(address=solana_sdk_ids::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
    #[account(mut,seeds=[b"pool"],bump)]
    pub inventory: Option<Box<Account<'info, Pool>>>,
    #[account(seeds=[b"paid-config"],bump,seeds::program=payments::ID)]
    pub config: Option<Box<Account<'info, PaidConfig>>>,
    #[account(mut)]
    pub machine: Option<Box<Account<'info, Machine>>>,
    pub payment_mint: Option<Box<InterfaceAccount<'info, Mint>>>,
    #[account(mut)]
    pub buyer_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(mut)]
    pub escrow_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    pub token_program: Option<Interface<'info, TokenInterface>>,
    pub system_program: Program<'info, System>,
}

fn snapshot(weighted: bool, root: &[u8; 32], t: &Ticket) -> [u8; 32] {
    let [m0, m1, m2, m3] = t.available_before.map(u128::to_le_bytes);
    let [w0, w1, w2, w3] = t.weights.map(u32::to_le_bytes);
    hashv(&[
        b"luster/gacha/ecvrf/snapshot/1",
        &[u8::from(weighted)],
        root,
        &t.odds_version.to_le_bytes(),
        &m0,
        &m1,
        &m2,
        &m3,
        &w0,
        &w1,
        &w2,
        &w3,
    ])
    .to_bytes()
}

impl EcvrfRecord {
    fn binding(&self, t: &Ticket) -> [u8; 32] {
        hashv(&[
            b"luster/gacha/ecvrf/quote/1",
            crate::ID.as_ref(),
            &self.deployment,
            t.pool.as_ref(),
            self.receipt.as_ref(),
            t.buyer.as_ref(),
            &t.request_id,
            &self.public_key,
            &self.snapshot,
            t.treasury.as_ref(),
            &self.timeout.to_le_bytes(),
            self.pool_mint.as_ref(),
            &self.pool_price.to_le_bytes(),
        ])
        .to_bytes()
    }

    fn input(&self, binding: &[u8; 32]) -> [u8; 32] {
        hashv(&[
            b"luster/gacha/ecvrf/input/1",
            binding,
            &self.quote_digest,
            &self.accepted_slot.to_le_bytes(),
        ])
        .to_bytes()
    }
}

pub fn request(
    ctx: Context<RequestEcvrf>,
    pool: Pubkey,
    nonce: [u8; 16],
    quote: Vec<u8>,
) -> Result<()> {
    let a = ctx.accounts;
    let t = &mut a.receipt;
    let id = t.key();
    let buyer = a.buyer.key();
    let weighted = a.machine.is_some();
    let (signer, treasury, timeout, root, pool_mint, pool_price) =
        match (&mut a.inventory, &a.config, &mut a.machine) {
            (Some(p), Some(c), None) => {
                require_keys_eq!(p.key(), pool, InventoryError::InvalidPolicy);
                require!(p.seeded == SIZE, InventoryError::PoolNotSealed);
                require!(p.available != 0, InventoryError::SoldOut);
                require!(
                    p.queue.len() == usize::from(p.settled),
                    InventoryError::WaitForHead
                );
                t.available_before[0] = p.available;
                t.weights[0] = 1;
                p.queue.push(id);
                (
                    c.quote_signer,
                    c.treasury,
                    FIXED_TIMEOUT,
                    p.root,
                    Pubkey::default(),
                    0,
                )
            }
            (None, None, Some(p)) => {
                require_keys_eq!(p.key(), pool, InventoryError::InvalidPolicy);
                p.unlocked()?;
                require!(!p.paused, InventoryError::Paused);
                require!(
                    p.available.iter().any(|mask| *mask != 0),
                    InventoryError::Empty
                );
                t.available_before = p.available;
                t.weights = p.policy.weights;
                t.odds_version = p.version;
                p.pending = Some(id);
                (
                    p.quote_signer,
                    p.treasury,
                    p.policy.timeout_slots,
                    [0; 32],
                    p.currency_mint,
                    p.price,
                )
            }
            _ => return err!(InventoryError::InvalidPolicy),
        };
    let accepted_slot = Clock::get()?.slot;
    t.pool = pool;
    t.buyer = buyer;
    t.request_id = nonce;
    t.bump = ctx.bumps.receipt;
    t.randomness = a.record.key();
    t.treasury = treasury;
    t.deadline_slot = accepted_slot
        .checked_add(timeout)
        .ok_or(InventoryError::Overflow)?;
    t.state = TicketState::Pending;
    let r = &mut a.record;
    r.receipt = id;
    r.deployment = a.ecvrf_config.deployment;
    r.public_key = a.ecvrf_config.public_key;
    r.root = root;
    r.snapshot = snapshot(weighted, &root, t);
    r.quote_digest = hashv(&[&quote]).to_bytes();
    r.accepted_slot = accepted_slot;
    r.timeout = timeout;
    r.pool_mint = pool_mint;
    r.pool_price = pool_price;
    let binding = r.binding(t);
    t.seed = r.input(&binding);
    let q = payments::validate_quote(
        &quote,
        crate::ID,
        buyer,
        binding[..16].try_into().unwrap(),
        &PaidConfig {
            admin: signer,
            quote_signer: signer,
            treasury: id,
        },
        &a.instructions,
    )?;
    if weighted && q.mint == pool_mint {
        require!(q.amount == pool_price, InventoryError::InvalidPayment);
    }
    if let Some(mint) = &a.payment_mint {
        require!(
            mint.to_account_info().data_len() == 82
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
    t.amount = q.amount;
    t.payment_mint = q.mint;
    emit!(DrawRequested {
        pool,
        receipt: id,
        buyer,
        request_id: nonce,
        seed: t.seed,
        randomness: t.randomness,
        version: t.odds_version,
        payment_mint: q.mint,
        amount: q.amount,
        ticket_price: pool_price,
        deadline_slot: t.deadline_slot,
    });
    emit!(EcvrfBound {
        receipt: id,
        deployment: r.deployment,
        public_key: r.public_key,
        root,
        snapshot: r.snapshot,
        available: t.available_before,
        weights: t.weights,
        quote_binding: binding,
        quote_digest: r.quote_digest,
        accepted_slot,
        timeout,
        proceeds: treasury,
        pool_mint,
        pool_price,
        quote_signer: signer,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct SettleEcvrf<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut,has_one=buyer,constraint=receipt.randomness == record.key() @ InventoryError::WrongProof)]
    pub receipt: Box<Account<'info, Ticket>>,
    #[account(mut,has_one=receipt,seeds=[b"ecvrf-record",receipt.key().as_ref()],bump)]
    pub record: Box<Account<'info, EcvrfRecord>>,
    /// CHECK: Ticket recipient.
    pub buyer: UncheckedAccount<'info>,
    #[account(mut,seeds=[b"pool"],bump)]
    pub inventory: Option<Box<Account<'info, Pool>>>,
    #[account(mut)]
    pub machine: Option<Box<Account<'info, Machine>>>,
    #[account(mut)]
    pub prize: Option<Account<'info, Prize>>,
    /// CHECK: Registered rent payer, verified before delivery and closure.
    #[account(mut)]
    pub rent_payer: Option<UncheckedAccount<'info>>,
    pub core: CoreAsset<'info>,
    pub system_program: Program<'info, System>,
}

pub fn settle(ctx: Context<SettleEcvrf>, proof: [u8; 80]) -> Result<()> {
    let a = ctx.accounts;
    let t = &mut a.receipt;
    let r = &mut a.record;
    let slot = Clock::get()?.slot;
    require!(
        t.state == TicketState::Pending && r.settlement.is_none() && slot < t.deadline_slot,
        InventoryError::InvalidState
    );
    require!(
        r.snapshot == snapshot(a.machine.is_some(), &r.root, t)
            && t.seed == r.input(&r.binding(t))
            && valid_point(proof[..32].try_into().unwrap()),
        InventoryError::WrongProof
    );
    let output = Proof(proof)
        .verify(&PublicKey(r.public_key), &t.seed)
        .map_err(|_| InventoryError::WrongProof)?;
    let seed = hashv(&[b"luster/gacha/ecvrf/selection/1", &output]).to_bytes();
    let prize_key = match (&mut a.inventory, &mut a.machine, &a.prize, &a.rent_payer) {
        (Some(pool), None, None, None) => {
            require_keys_eq!(pool.key(), t.pool, InventoryError::InvalidPolicy);
            pool.check_head(t.key())?;
            require!(
                pool.available == t.available_before[0] && pool.root == r.root,
                InventoryError::WrongProof
            );
            let serial = selection::fixed_serial(&seed, t.available_before[0])?;
            let asset = Pubkey::find_program_address(&[b"coin", &[serial]], &crate::ID).0;
            let collection = Pubkey::find_program_address(&[b"collection"], &crate::ID).0;
            require_keys_eq!(asset, a.core.asset.key(), InventoryError::WrongAsset);
            require!(
                a.core
                    .collection
                    .as_ref()
                    .is_some_and(|x| x.key() == collection),
                InventoryError::WrongAsset
            );
            a.core.transfer(
                &a.payer,
                &pool.to_account_info(),
                &a.buyer,
                &a.system_program,
                &[&[
                    b"pool",
                    &[ctx.bumps.inventory.ok_or(InventoryError::InvalidPolicy)?],
                ]],
            )?;
            pool.take_serial(serial);
            t.position = serial;
            t.asset = asset;
            t.state = TicketState::Won;
            asset
        }
        (None, Some(pool), Some(prize), Some(rent_payer)) => {
            require_keys_eq!(pool.key(), t.pool, InventoryError::InvalidPolicy);
            require!(
                pool.pending == Some(t.key())
                    && pool.available == t.available_before
                    && pool.policy.weights == t.weights,
                InventoryError::WrongProof
            );
            let (tier, position) =
                selection::weighted_position(&seed, &t.weights, &t.available_before)?;
            let expected = Pubkey::find_program_address(
                &[b"prize", t.pool.as_ref(), &[tier], &[position]],
                &crate::ID,
            )
            .0;
            require_keys_eq!(expected, prize.key(), InventoryError::InvalidPrize);
            require_keys_eq!(prize.pool, t.pool, InventoryError::InvalidPrize);
            require_keys_eq!(
                prize.rent_payer,
                rent_payer.key(),
                InventoryError::InvalidPrize
            );
            tickets::deliver(
                pool,
                t,
                prize,
                &a.core,
                &a.payer,
                &a.buyer,
                &a.system_program,
                (tier, position),
            )?;
            prize.close(rent_payer.to_account_info())?;
            expected
        }
        _ => return err!(InventoryError::InvalidPolicy),
    };
    let commitment = hashv(&[
        b"luster/gacha/ecvrf/commit/1",
        crate::ID.as_ref(),
        &r.deployment,
        t.pool.as_ref(),
        r.receipt.as_ref(),
        &r.public_key,
        &t.seed,
        &r.snapshot,
        &proof,
        &output,
        &[t.tier],
        &[t.position],
        t.asset.as_ref(),
    ])
    .to_bytes();
    r.settlement = Some(EcvrfSettlement {
        proof,
        output,
        commitment,
        prize: prize_key,
        slot,
    });
    emit!(EcvrfDelivered {
        receipt: t.key(),
        asset: t.asset,
        prize: prize_key,
        tier: t.tier,
        position: t.position,
        proof,
        output,
        commitment,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct RefundEcvrf<'info> {
    #[account(mut,constraint=receipt.randomness == record.key() @ InventoryError::WrongProof)]
    pub receipt: Box<Account<'info, Ticket>>,
    #[account(has_one=receipt,seeds=[b"ecvrf-record",receipt.key().as_ref()],bump)]
    pub record: Box<Account<'info, EcvrfRecord>>,
    #[account(mut,seeds=[b"pool"],bump)]
    pub inventory: Option<Box<Account<'info, Pool>>>,
    #[account(mut)]
    pub machine: Option<Box<Account<'info, Machine>>>,
}

pub fn refund(ctx: Context<RefundEcvrf>) -> Result<()> {
    let a = ctx.accounts;
    let t = &mut a.receipt;
    require!(
        t.state == TicketState::Pending
            && a.record.settlement.is_none()
            && Clock::get()?.slot >= t.deadline_slot,
        InventoryError::InvalidState
    );
    match (&mut a.inventory, &mut a.machine) {
        (Some(pool), None) => {
            require_keys_eq!(pool.key(), t.pool, InventoryError::InvalidPolicy);
            pool.check_head(t.key())?;
            let head = usize::from(pool.settled);
            pool.queue.remove(head);
        }
        (None, Some(pool)) => {
            require_keys_eq!(pool.key(), t.pool, InventoryError::InvalidPolicy);
            require!(pool.pending == Some(t.key()), InventoryError::InvalidState);
            pool.pending = None;
        }
        _ => return err!(InventoryError::InvalidPolicy),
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
        deadline_slot: t.deadline_slot,
    });
    Ok(())
}

#[event]
pub struct EcvrfConfigured {
    pub pool: Pubkey,
    pub deployment: [u8; 32],
    pub public_key: [u8; 32],
}

#[event]
pub struct EcvrfBound {
    pub receipt: Pubkey,
    pub deployment: [u8; 32],
    pub public_key: [u8; 32],
    pub root: [u8; 32],
    pub snapshot: [u8; 32],
    pub available: [u128; 4],
    pub weights: [u32; 4],
    pub quote_binding: [u8; 32],
    pub quote_digest: [u8; 32],
    pub accepted_slot: u64,
    pub timeout: u64,
    pub proceeds: Pubkey,
    pub pool_mint: Pubkey,
    pub pool_price: u64,
    pub quote_signer: Pubkey,
}

#[event]
pub struct EcvrfDelivered {
    pub receipt: Pubkey,
    pub asset: Pubkey,
    pub prize: Pubkey,
    pub tier: u8,
    pub position: u8,
    pub proof: [u8; 80],
    pub output: [u8; 64],
    pub commitment: [u8; 32],
}
