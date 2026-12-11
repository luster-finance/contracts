use crate::{
    machine::{Machine, Prize, Ticket, TicketState},
    InventoryError, Pool, Receipt,
};
use anchor_lang::prelude::*;

impl Pool {
    pub(super) fn check_head(&self, receipt: Pubkey) -> Result<()> {
        require!(
            self.queue.get(usize::from(self.settled)) == Some(&receipt),
            InventoryError::WaitForHead
        );
        Ok(())
    }

    pub(super) fn record_settlement(&mut self, receipt: &mut Receipt, serial: u8) {
        receipt.before = self.available;
        receipt.serial = serial;
        receipt.sequence = self.settled;
        self.take_serial(serial);
    }

    pub(super) fn take_serial(&mut self, serial: u8) {
        self.available &= !(1u128 << (serial - 1));
        self.settled += 1;
    }
}

impl Machine {
    pub(super) fn record_win(
        &mut self,
        ticket: &mut Ticket,
        prize: &Prize,
        slot: u64,
    ) -> Result<()> {
        self.remove(prize)?;
        self.pending = None;
        ticket.state = TicketState::Won;
        ticket.tier = prize.tier;
        ticket.position = prize.position;
        ticket.asset = prize.asset;
        ticket.declared_value = prize.declared_value;
        ticket.buyback_amount = ((u128::from(prize.declared_value)
            * u128::from(self.policy.buyback_bps))
            / 10_000) as u64;
        ticket.buyback_until = slot.checked_add(216_000).ok_or(InventoryError::Overflow)?;
        Ok(())
    }
}
