use crate::{
    contexts::{Currency, OfferFunds},
    state::MarketError,
};
use anchor_lang::{prelude::*, system_program};
use anchor_spl::{
    associated_token::get_associated_token_address_with_program_id,
    token_interface::{self, CloseAccount, TokenAccount, TransferChecked},
};
use mpl_core::types::Royalties;

impl<'info> Currency<'info> {
    pub fn key_checked(&self) -> Result<Pubkey> {
        match (&self.mint, &self.token_program) {
            (None, None) => Ok(Pubkey::default()),
            (Some(m), Some(p))
                if m.to_account_info().owner == &p.key()
                    && m.to_account_info().data_len() == anchor_spl::token::Mint::LEN =>
            {
                Ok(m.key())
            }
            _ => err!(MarketError::Currency),
        }
    }
    fn destination(&self, owner: Pubkey) -> Pubkey {
        match (&self.mint, &self.token_program) {
            (Some(m), Some(p)) => {
                get_associated_token_address_with_program_id(&owner, &m.key(), &p.key())
            }
            _ => owner,
        }
    }
    pub fn token(
        &self,
        owner: Pubkey,
        a: &Option<InterfaceAccount<'info, TokenAccount>>,
        canonical: bool,
    ) -> Result<()> {
        match (&self.mint, &self.token_program, a) {
            (None, None, None) => Ok(()),
            (Some(m), Some(p), Some(t))
                if (t.key() == self.destination(owner)
                    || (!canonical
                        && t.delegate.is_none()
                        && t.close_authority.is_none()
                        && t.to_account_info().data_len()
                            == anchor_spl::token::TokenAccount::LEN))
                    && t.owner == owner
                    && t.mint == m.key()
                    && t.to_account_info().owner == &p.key() =>
            {
                Ok(())
            }
            _ => err!(MarketError::Recipient),
        }
    }
    fn pay(
        &self,
        authority: &AccountInfo<'info>,
        source: Option<&InterfaceAccount<'info, TokenAccount>>,
        to: &AccountInfo<'info>,
        amount: u64,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        if amount == 0 {
            return Ok(());
        }
        if let (Some(m), Some(p), Some(from)) = (&self.mint, &self.token_program, source) {
            token_interface::transfer_checked(
                CpiContext::new_with_signer(
                    p.key(),
                    TransferChecked {
                        from: from.to_account_info(),
                        mint: m.to_account_info(),
                        to: to.clone(),
                        authority: authority.clone(),
                    },
                    seeds,
                ),
                amount,
                m.decimals,
            )
        } else if seeds.is_empty() {
            system_program::transfer(
                CpiContext::new(
                    system_program::ID,
                    system_program::Transfer {
                        from: authority.clone(),
                        to: to.clone(),
                    },
                ),
                amount,
            )
        } else {
            authority.sub_lamports(amount)?;
            to.add_lamports(amount)?;
            Ok(())
        }
    }
}

impl<'info> OfferFunds<'info> {
    pub fn validate_vault(&self, offer: Pubkey, mint: Pubkey) -> Result<()> {
        require_keys_eq!(self.currency.key_checked()?, mint, MarketError::Currency);
        self.currency.token(offer, &self.vault, true)
    }
    pub fn deposit(
        &self,
        buyer: &AccountInfo<'info>,
        offer: &AccountInfo<'info>,
        price: u64,
    ) -> Result<()> {
        self.currency.token(*buyer.key, &self.buyer_token, true)?;
        let destination = self
            .vault
            .as_ref()
            .map_or_else(|| offer.clone(), |v| v.to_account_info());
        self.currency
            .pay(buyer, self.buyer_token.as_ref(), &destination, price, &[])
    }
    pub fn close(
        &self,
        buyer: &AccountInfo<'info>,
        offer: &AccountInfo<'info>,
        spent: u64,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        if let (Some(v), Some(p)) = (&self.vault, &self.currency.token_program) {
            let refund = v.amount.checked_sub(spent).ok_or(MarketError::Split)?;
            if refund > 0 {
                self.currency.token(*buyer.key, &self.buyer_token, false)?;
                let to = self.buyer_token.as_ref().ok_or(MarketError::Recipient)?;
                self.currency
                    .pay(offer, Some(v), &to.to_account_info(), refund, seeds)?;
            }
            token_interface::close_account(CpiContext::new_with_signer(
                p.key(),
                CloseAccount {
                    account: v.to_account_info(),
                    destination: buyer.clone(),
                    authority: offer.clone(),
                },
                seeds,
            ))?;
        }
        // Anchor closes the offer to its buyer, including all remaining SOL.
        Ok(())
    }
}

fn fraction(amount: u64, n: u16, d: u16) -> u64 {
    ((u128::from(amount) * u128::from(n)) / u128::from(d)) as u64
}

pub struct Settlement<'a, 'info> {
    pub currency: &'a Currency<'info>,
    pub authority: &'a AccountInfo<'info>,
    pub source: Option<&'a InterfaceAccount<'info, TokenAccount>>,
    pub recipients: &'a [AccountInfo<'info>],
}
impl Settlement<'_, '_> {
    pub fn execute(
        &self,
        price: u64,
        min: u64,
        seller: Pubkey,
        policy: &crate::state::Policy,
        royalty: Option<&Royalties>,
        seeds: &[&[&[u8]]],
    ) -> Result<(u64, u64)> {
        let fee = fraction(price, policy.fee_bps, 10000);
        let total = royalty.map_or(0, |r| fraction(price, r.basis_points, 10000));
        let net = price
            .checked_sub(fee)
            .and_then(|p| p.checked_sub(total))
            .ok_or(MarketError::Split)?;
        require!(net >= min, MarketError::Price);
        let creators = royalty.map_or(&[][..], |r| r.creators.as_slice());
        require!(
            self.recipients.len() == 2 + creators.len(),
            MarketError::Recipient
        );
        let mut remaining = total;
        for (i, to) in self.recipients.iter().enumerate() {
            let (who, amount) = match i {
                0 => (seller, net),
                1 => (policy.treasury, fee),
                _ => {
                    let c = &creators[i - 2];
                    let share = if i + 1 == self.recipients.len() {
                        remaining
                    } else {
                        fraction(total, c.percentage.into(), 100)
                    };
                    remaining = remaining.checked_sub(share).ok_or(MarketError::Split)?;
                    (c.address, share)
                }
            };
            // An escrow cannot pay itself then return that share as rent/surplus.
            require!(
                seeds.is_empty() || who != *self.authority.key,
                MarketError::Recipient
            );
            require_keys_eq!(
                self.currency.destination(who),
                *to.key,
                MarketError::Recipient
            );
            if let Some(p) = &self.currency.token_program {
                require_keys_eq!(p.key(), *to.owner, MarketError::Recipient);
                let dest = TokenAccount::try_deserialize(&mut &to.try_borrow_data()?[..])?;
                require_keys_eq!(dest.owner, who, MarketError::Recipient);
            }
            self.currency
                .pay(self.authority, self.source, to, amount, seeds)?;
        }
        Ok((fee, total))
    }
}

#[cfg(test)]
mod tests {
    use super::fraction;

    #[test]
    fn fee_rounds_down_at_one_lamport_and_full_width_prices() {
        assert_eq!(fraction(39, 250, 10_000), 0);
        assert_eq!(fraction(40, 250, 10_000), 1);
        assert_eq!(fraction(u64::MAX, 1_000, 10_000), u64::MAX / 10);
    }
}
