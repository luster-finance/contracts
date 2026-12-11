use crate::{machine::Machine, machine_accounts::CoreAsset, Settle};
use anchor_lang::prelude::*;
use mpl_core::instructions::TransferV1CpiBuilder;

impl Settle<'_> {
    pub(super) fn release_prize(&self, pool_bump: u8) -> Result<()> {
        TransferV1CpiBuilder::new(&self.core_program)
            .asset(&self.asset)
            .collection(Some(&self.collection))
            .payer(&self.payer)
            .authority(Some(&self.pool.to_account_info()))
            .new_owner(&self.buyer)
            .system_program(Some(&self.system_program))
            .invoke_signed(&[&[b"pool", &[pool_bump]]])?;
        Ok(())
    }
}

impl<'info> CoreAsset<'info> {
    pub fn transfer(
        &self,
        payer: &AccountInfo<'info>,
        authority: &AccountInfo<'info>,
        recipient: &AccountInfo<'info>,
        system: &AccountInfo<'info>,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        TransferV1CpiBuilder::new(&self.core_program)
            .asset(&self.asset)
            .collection(self.collection.as_deref())
            .payer(payer)
            .authority(Some(authority))
            .new_owner(recipient)
            .system_program(Some(system))
            .invoke_signed(seeds)?;
        Ok(())
    }

    pub fn release(
        &self,
        payer: &AccountInfo<'info>,
        pool: &Account<'info, Machine>,
        recipient: &AccountInfo<'info>,
        system: &AccountInfo<'info>,
    ) -> Result<()> {
        self.transfer(
            payer,
            &pool.to_account_info(),
            recipient,
            system,
            &[&[b"machine", &pool.pool_id.to_le_bytes(), &[pool.bump]]],
        )
    }
}
