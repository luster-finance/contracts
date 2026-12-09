use crate::{events::*, machine::*, machine_accounts::*};
use anchor_lang::prelude::*;
use mpl_core::{
    accounts::{BaseAssetV1, BaseCollectionV1},
    instructions::TransferV1CpiBuilder,
    types::{Key as CoreKey, UpdateAuthority},
};

pub fn create(
    ctx: Context<CreateMachine>,
    pool_id: u64,
    admin: Pubkey,
    quote_signer: Pubkey,
    treasury: Pubkey,
    price: u64,
    policy: Policy,
) -> Result<()> {
    let p = &mut ctx.accounts.pool;
    validate_keys(admin, quote_signer, treasury)?;
    policy.validate()?;
    require!(price > 0, MachineError::InvalidPolicy);
    p.pool_id = pool_id;
    p.bump = ctx.bumps.pool;
    p.admin = admin;
    p.quote_signer = quote_signer;
    p.treasury = treasury;
    p.currency_mint = ctx.accounts.currency_mint.key();
    p.decimals = ctx.accounts.currency_mint.decimals;
    p.price = price;
    p.policy = policy;
    p.paused = true;
    p.advance()?;
    emit!(PoolCreated {
        pool: p.key(),
        pool_id,
        admin,
        quote_signer,
        treasury,
        currency_mint: p.currency_mint,
        decimals: p.decimals,
        ticket_price: price,
        weights: policy.weights,
        buyback_bps: policy.buyback_bps,
        timeout_slots: policy.timeout_slots,
        version: p.version,
        paused: p.paused
    });
    Ok(())
}

fn validate_keys(admin: Pubkey, signer: Pubkey, treasury: Pubkey) -> Result<()> {
    require!(
        [admin, signer, treasury]
            .iter()
            .all(|k| *k != Pubkey::default()),
        MachineError::InvalidPolicy
    );
    Ok(())
}

pub fn update(
    ctx: Context<ManageMachine>,
    admin: Pubkey,
    quote_signer: Pubkey,
    treasury: Pubkey,
    policy: Policy,
    paused: bool,
) -> Result<()> {
    let p = &mut ctx.accounts.pool;
    validate_keys(admin, quote_signer, treasury)?;
    policy.validate()?;
    // Pause may be toggled with an outstanding ticket. Winners and terms are snapshotted.
    if p.pending.is_some() {
        require!(
            p.admin == admin
                && p.quote_signer == quote_signer
                && p.treasury == treasury
                && p.policy == policy,
            MachineError::DrawInProgress
        );
    }
    p.admin = admin;
    p.quote_signer = quote_signer;
    p.treasury = treasury;
    p.policy = policy;
    p.paused = paused;
    p.advance()?;
    emit!(PoolUpdated {
        pool: p.key(),
        admin,
        quote_signer,
        treasury,
        weights: policy.weights,
        buyback_bps: policy.buyback_bps,
        timeout_slots: policy.timeout_slots,
        version: p.version,
        paused
    });
    Ok(())
}

pub fn set_price(ctx: Context<ManageMachine>, price: u64) -> Result<()> {
    let p = &mut ctx.accounts.pool;
    p.unlocked()?;
    require!(price > 0, MachineError::InvalidPolicy);
    let old_price = p.price;
    p.price = price;
    p.advance()?;
    emit!(PriceChanged {
        pool: p.key(),
        admin: p.admin,
        currency_mint: p.currency_mint,
        old_price,
        ticket_price: price,
        version: p.version
    });
    Ok(())
}

pub fn register(
    ctx: Context<RegisterPrize>,
    tier: u8,
    position: u8,
    declared_value: u64,
) -> Result<()> {
    let a = ctx.accounts;
    a.pool.unlocked()?;
    a.core.admit(a.pool.key(), a.admin.key())?;
    a.pool.insert(tier, position, declared_value)?;
    a.core.transfer(
        &a.payer,
        &a.admin,
        &a.pool.to_account_info(),
        &a.system_program,
        &[],
    )?;
    a.prize.set_inner(Prize {
        pool: a.pool.key(),
        asset: a.core.asset.key(),
        tier,
        position,
        declared_value,
        rent_payer: a.payer.key(),
    });
    emit!(PrizeRegistered {
        pool: a.pool.key(),
        prize: a.prize.key(),
        asset: a.prize.asset,
        admin: a.admin.key(),
        tier,
        position,
        declared_value,
        version: a.pool.version
    });
    Ok(())
}

pub fn remove(ctx: Context<RemovePrize>) -> Result<()> {
    let a = ctx.accounts;
    a.pool.unlocked()?;
    require_keys_eq!(
        a.prize.asset,
        a.core.asset.key(),
        MachineError::InvalidPrize
    );
    a.pool.remove(&a.prize)?;
    a.core
        .release(&a.payer, &a.pool, &a.admin, &a.system_program)?;
    emit!(PrizeRemoved {
        pool: a.pool.key(),
        prize: a.prize.key(),
        asset: a.prize.asset,
        admin: a.admin.key(),
        tier: a.prize.tier,
        position: a.prize.position,
        declared_value: a.prize.declared_value,
        version: a.pool.version
    });
    Ok(())
}

impl<'info> CoreAsset<'info> {
    pub fn admit(&self, pool: Pubkey, owner: Pubkey) -> Result<()> {
        let data = self.asset.try_borrow_data()?;
        require!(data.len() <= 4096, MachineError::UnsafeAsset);
        // Deserializing the whole slice rejects all trailing plugin registries and adapters.
        let base: BaseAssetV1 = borsh::from_slice(&data).map_err(|_| MachineError::UnsafeAsset)?;
        require!(
            base.key == CoreKey::AssetV1 && base.owner == owner,
            MachineError::UnsafeAsset
        );
        match (base.update_authority, self.collection.as_ref()) {
            (UpdateAuthority::None, None) => Ok(()),
            (UpdateAuthority::Address(key), None) if key == pool => Ok(()),
            (UpdateAuthority::Collection(key), Some(collection)) if key == collection.key() => {
                let data = collection.try_borrow_data()?;
                require!(data.len() <= 4096, MachineError::UnsafeAsset);
                let base: BaseCollectionV1 =
                    borsh::from_slice(&data).map_err(|_| MachineError::UnsafeAsset)?;
                require!(
                    base.key == CoreKey::CollectionV1 && base.update_authority == pool,
                    MachineError::UnsafeAsset
                );
                Ok(())
            }
            _ => err!(MachineError::UnsafeAsset),
        }
    }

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
