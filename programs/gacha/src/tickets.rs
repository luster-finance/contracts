use crate::{events::*, machine::*, machine_accounts::*};
use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::get_associated_token_address_with_program_id as ata, token, token_interface,
};
use solana_sha256_hasher::hashv;

#[allow(clippy::too_many_arguments)]
pub(super) fn deliver<'info>(
    p: &mut Account<'info, Machine>,
    t: &mut Account<'info, Ticket>,
    prize: &Account<'info, Prize>,
    core: &CoreAsset<'info>,
    payer: &Signer<'info>,
    buyer: &UncheckedAccount<'info>,
    system: &Program<'info, System>,
    (tier, position): (u8, u8),
) -> Result<()> {
    require!(
        prize.tier == tier && prize.position == position && prize.asset == core.asset.key(),
        MachineError::InvalidPrize
    );
    core.release(payer, p, buyer, system)?;
    p.record_win(t, prize, Clock::get()?.slot)?;
    emit!(DrawFulfilled {
        pool: p.key(),
        receipt: t.key(),
        buyer: t.buyer,
        seed: t.seed,
        randomness: t.randomness,
        odds_version: t.odds_version,
        version: p.version,
        tier,
        position,
        prize: prize.key(),
        asset: t.asset,
        declared_value: t.declared_value,
        buyback_amount: t.buyback_amount,
        available_before: t.available_before
    });
    Ok(())
}

pub fn claim(ctx: Context<ClaimPayment>) -> Result<()> {
    let a = ctx.accounts;
    let t = &mut a.receipt;
    require!(
        t.state != TicketState::Pending && !t.claimed,
        MachineError::InvalidState
    );
    let refunded = t.state == TicketState::Refunded;
    let recipient = if refunded { t.buyer } else { t.treasury };
    require_keys_eq!(recipient, a.recipient.key(), MachineError::InvalidPayment);
    if t.payment_mint == payments::NATIVE_MINT {
        require!(
            a.payment_mint.is_none()
                && a.escrow_token.is_none()
                && a.recipient_token.is_none()
                && a.token_program.is_none(),
            MachineError::InvalidPayment
        );
        t.sub_lamports(t.amount)?;
        a.recipient.add_lamports(t.amount)?;
    } else {
        let (Some(mint), Some(from), Some(to), Some(token_program)) = (
            &a.payment_mint,
            &a.escrow_token,
            &a.recipient_token,
            &a.token_program,
        ) else {
            return err!(MachineError::InvalidPayment);
        };
        require_keys_eq!(t.payment_mint, mint.key(), MachineError::InvalidPayment);
        require_keys_eq!(
            from.key(),
            ata(&t.key(), &mint.key(), &token_program.key()),
            MachineError::InvalidPayment
        );
        require_keys_eq!(
            to.key(),
            ata(&recipient, &mint.key(), &token_program.key()),
            MachineError::InvalidPayment
        );
        require!(
            to.owner == recipient && from.amount >= t.amount,
            MachineError::InvalidPayment
        );
        let seeds: &[&[u8]] = &[
            b"ticket",
            t.pool.as_ref(),
            t.buyer.as_ref(),
            &t.request_id,
            &[t.bump],
        ];
        let signer = &[seeds];
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                token_program.key(),
                token_interface::TransferChecked {
                    from: from.to_account_info(),
                    to: to.to_account_info(),
                    mint: mint.to_account_info(),
                    authority: t.to_account_info(),
                },
                signer,
            ),
            from.amount,
            mint.decimals,
        )?;
        token_interface::close_account(CpiContext::new_with_signer(
            token_program.key(),
            token_interface::CloseAccount {
                account: from.to_account_info(),
                destination: a.buyer.to_account_info(),
                authority: t.to_account_info(),
            },
            signer,
        ))?;
    }
    t.claimed = true;
    emit!(PaymentClaimed {
        pool: t.pool,
        receipt: t.key(),
        buyer: t.buyer,
        recipient,
        payment_mint: t.payment_mint,
        amount: t.amount,
        refunded
    });
    Ok(())
}

pub fn buyback(ctx: Context<Buyback>, position: u8, expires_slot: u64) -> Result<()> {
    let a = ctx.accounts;
    let p = &mut a.pool;
    let t = &mut a.receipt;
    p.unlocked()?;
    require!(
        !p.paused
            && t.state == TicketState::Won
            && t.buyback_amount > 0
            && Clock::get()?.slot <= expires_slot
            && expires_slot <= t.buyback_until,
        MachineError::NoBuyback
    );
    require_keys_eq!(t.asset, a.core.asset.key(), MachineError::InvalidPrize);
    let offer = hashv(&[
        b"luster-machine/buyback",
        crate::ID.as_ref(),
        t.pool.as_ref(),
        t.key().as_ref(),
        t.buyer.as_ref(),
        t.asset.as_ref(),
        p.currency_mint.as_ref(),
        &t.buyback_amount.to_le_bytes(),
        &expires_slot.to_le_bytes(),
    ]);
    payments::verify_quote_signature(&a.instructions, &p.quote_signer, offer.as_ref())?;
    a.core.admit(p.key(), t.buyer)?;
    p.insert(t.tier, position, t.declared_value)?;
    a.core.transfer(
        &a.buyer,
        &a.buyer,
        &p.to_account_info(),
        &a.system_program,
        &[],
    )?;
    a.payout.send(p, t.buyer, t.buyback_amount)?;
    a.prize.set_inner(Prize {
        pool: p.key(),
        asset: t.asset,
        tier: t.tier,
        position,
        declared_value: t.declared_value,
        rent_payer: t.buyer,
    });
    t.state = TicketState::BoughtBack;
    emit!(BuybackExecuted {
        pool: p.key(),
        receipt: t.key(),
        buyer: t.buyer,
        prize: a.prize.key(),
        asset: t.asset,
        tier: t.tier,
        position,
        declared_value: t.declared_value,
        currency_mint: p.currency_mint,
        amount: t.buyback_amount,
        version: p.version
    });
    Ok(())
}

impl<'info> CurrencyTransfer<'info> {
    fn send(&self, pool: &Account<'info, Machine>, recipient: Pubkey, amount: u64) -> Result<()> {
        require_keys_eq!(
            self.currency_mint.key(),
            pool.currency_mint,
            MachineError::InvalidPayment
        );
        require_keys_eq!(
            self.vault.key(),
            ata(&pool.key(), &pool.currency_mint, &token::ID),
            MachineError::InvalidPayment
        );
        require_keys_eq!(
            self.destination.key(),
            ata(&recipient, &pool.currency_mint, &token::ID),
            MachineError::InvalidPayment
        );
        require!(
            self.destination.owner == recipient && self.destination.key() != self.vault.key(),
            MachineError::InvalidPayment
        );
        token::transfer_checked(
            CpiContext::new_with_signer(
                token::ID,
                token::TransferChecked {
                    from: self.vault.to_account_info(),
                    mint: self.currency_mint.to_account_info(),
                    to: self.destination.to_account_info(),
                    authority: pool.to_account_info(),
                },
                &[&[b"machine", &pool.pool_id.to_le_bytes(), &[pool.bump]]],
            ),
            amount,
            pool.decimals,
        )
    }
}

pub fn withdraw(ctx: Context<WithdrawTreasury>, amount: u64) -> Result<()> {
    let a = ctx.accounts;
    let p = &a.pool;
    require!(amount > 0, MachineError::InvalidPayment);
    a.payout.send(p, p.treasury, amount)?;
    emit!(TreasuryWithdrawn {
        pool: p.key(),
        admin: p.admin,
        treasury: p.treasury,
        currency_mint: p.currency_mint,
        amount
    });
    Ok(())
}
