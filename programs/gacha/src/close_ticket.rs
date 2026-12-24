use anchor_lang::prelude::*;

use crate::{
    ecvrf::{request_expiry, EcvrfRecord},
    machine::{Ticket, TicketState},
    InventoryError,
};

const GRACE_SLOTS: u64 = 256;
const FUTURE_ID_HORIZON: i64 = 3_153_600_000;

#[event_cpi]
#[derive(Accounts)]
pub struct CloseEcvrfTicket<'info> {
    #[account(
        mut,
        close = buyer,
        has_one = buyer @ InventoryError::InvalidPayment,
        constraint = receipt.randomness == record.key() @ InventoryError::WrongProof,
    )]
    pub receipt: Box<Account<'info, Ticket>>,
    #[account(
        mut,
        close = buyer,
        seeds = [b"ecvrf-record", receipt.key().as_ref()],
        bump,
        has_one = receipt @ InventoryError::WrongProof,
    )]
    pub record: Box<Account<'info, EcvrfRecord>>,
    /// CHECK: The ticket fixes the recipient, which may have zero lamports.
    #[account(mut)]
    pub buyer: UncheckedAccount<'info>,
}

#[event]
pub struct EcvrfTicketClosed {
    pub version: u8,
    pub ticket_data: Vec<u8>,
    pub record_data: Vec<u8>,
    pub returned_lamports: u64,
}

#[inline(never)]
pub fn close(ctx: Context<CloseEcvrfTicket>) -> Result<()> {
    let a = &ctx.accounts;
    let receipt = &a.receipt;
    let clock = Clock::get()?;
    require!(
        receipt.claimed
            && match receipt.state {
                TicketState::Pending => false,
                TicketState::Refunded => a.record.settlement.is_none(),
                TicketState::Won | TicketState::BoughtBack => a.record.settlement.is_some(),
            },
        InventoryError::InvalidState
    );
    let grace_end = receipt
        .deadline_slot
        .checked_add(GRACE_SLOTS)
        .ok_or(InventoryError::Overflow)?;
    let buyback_open = receipt.state == TicketState::Won
        && receipt.buyback_amount > 0
        && clock.slot <= receipt.buyback_until;
    let now = clock.unix_timestamp;
    let expiry = request_expiry(receipt.request_id);
    // New IDs are permanently expired at close. A pre-update ID over a century ahead stays outside
    // the one-hour admission window for at least FUTURE_ID_HORIZON - 3_600 seconds from close.
    require!(
        clock.slot > grace_end
            && !buyback_open
            && (now > expiry || expiry > now.saturating_add(FUTURE_ID_HORIZON)),
        InventoryError::CloseNotReady
    );
    require_keys_eq!(a.program.key(), crate::ID, InventoryError::WrongProof);

    let ticket = receipt.to_account_info();
    let record = a.record.to_account_info();
    let returned_lamports = ticket
        .lamports()
        .checked_add(record.lamports())
        .ok_or(InventoryError::Overflow)?;
    let ticket_data = ticket.try_borrow_data()?.to_vec();
    let record_data = record.try_borrow_data()?.to_vec();
    emit_cpi!(EcvrfTicketClosed {
        version: 1,
        ticket_data,
        record_data,
        returned_lamports
    });
    Ok(())
}
