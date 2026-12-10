use anchor_lang::prelude::*;
use mpl_core::types::Key as CoreKey;

mod coin;
mod contexts;
mod payment;
mod state;
pub use contexts::*;
use payment::Settlement;
pub use state::*;

declare_id!("3cRDTSe3vLkKkGvfG9Rid8cTsPh5kFT6JzAaYCGgH6m4");

#[program]
pub mod marketplace {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, policy: Policy) -> Result<()> {
        ctx.accounts.market.configure(policy)
    }
    pub fn configure(ctx: Context<Configure>, policy: Policy) -> Result<()> {
        ctx.accounts.market.configure(policy)
    }
    pub fn list(ctx: Context<List>, price: u64, min_proceeds: u64, expiry: i64) -> Result<()> {
        let a = ctx.accounts;
        let mint = a.currency.key_checked()?;
        a.market.trading(mint)?;
        live(price, expiry)?;
        require!(min_proceeds <= price, MarketError::Price);
        let id = a.coin.identity(a.seller.key())?;
        let listing = Listing {
            asset: a.coin.asset.key(),
            collection: id.collection,
            design: id.design,
            seller: a.seller.key(),
            mint,
            price,
            min_proceeds,
            expiry,
        };
        a.coin.transfer(
            &a.seller,
            &a.seller,
            &a.listing.to_account_info(),
            &a.system_program,
            &[],
        )?;
        emit!(Listed {
            order: a.listing.key(),
            terms: listing.clone()
        });
        a.listing.set_inner(listing);
        Ok(())
    }
    pub fn update_listing(
        ctx: Context<Reprice>,
        price: u64,
        min_proceeds: u64,
        expiry: i64,
    ) -> Result<()> {
        let a = ctx.accounts;
        a.market.trading(a.listing.mint)?;
        live(a.listing.price, a.listing.expiry)?;
        live(price, expiry)?;
        require!(min_proceeds <= price, MarketError::Price);
        a.listing.price = price;
        a.listing.min_proceeds = min_proceeds;
        a.listing.expiry = expiry;
        emit!(ListingUpdated {
            order: a.listing.key(),
            terms: (*a.listing).clone()
        });
        Ok(())
    }
    pub fn delist(ctx: Context<WithdrawListing>) -> Result<()> {
        let a = ctx.accounts;
        let expired = Clock::get()?.unix_timestamp >= a.listing.expiry;
        require!(
            expired || a.caller.key() == a.seller.key(),
            MarketError::Authority
        );
        a.coin.transfer(
            &a.caller,
            &a.listing.to_account_info(),
            &a.seller,
            &a.system_program,
            &[&[b"listing", a.coin.asset.key.as_ref(), &[ctx.bumps.listing]]],
        )?;
        emit!(Delisted {
            order: a.listing.key(),
            seller: a.seller.key(),
            asset: a.coin.asset.key(),
            expired
        });
        Ok(())
    }
    pub fn buy<'info>(ctx: Context<'info, Buy<'info>>, expected_price: u64) -> Result<()> {
        let a = ctx.accounts;
        let order = &a.listing;
        let mint = a.currency.key_checked()?;
        a.market.trading(mint)?;
        live(order.price, order.expiry)?;
        require!(
            expected_price == order.price && mint == order.mint,
            MarketError::Price
        );
        require_keys_neq!(a.buyer.key(), a.seller.key(), MarketError::Authority);
        let id = a.coin.identity(order.key())?;
        require!(
            id.collection == order.collection && id.design == order.design,
            MarketError::Asset
        );
        a.currency.token(a.buyer.key(), &a.source_token, true)?;
        let (fee, royalty) = Settlement {
            currency: &a.currency,
            authority: &a.buyer,
            source: a.source_token.as_ref(),
            recipients: ctx.remaining_accounts,
        }
        .execute(
            order.price,
            order.min_proceeds,
            a.seller.key(),
            &a.market.policy,
            id.royalties.as_ref(),
            &[],
        )?;
        a.coin.transfer(
            &a.buyer,
            &order.to_account_info(),
            &a.buyer,
            &a.system_program,
            &[&[b"listing", a.coin.asset.key.as_ref(), &[ctx.bumps.listing]]],
        )?;
        emit!(Sold {
            order: order.key(),
            asset: order.asset,
            collection: id.collection,
            design: id.design,
            seller: order.seller,
            buyer: a.buyer.key(),
            mint,
            price: order.price,
            fee,
            royalty,
            timestamp: Clock::get()?.unix_timestamp
        });
        Ok(())
    }
    pub fn make_offer(
        ctx: Context<MakeOffer>,
        nonce: u64,
        collection_bid: bool,
        price: u64,
        expiry: i64,
    ) -> Result<()> {
        let a = ctx.accounts;
        let mint = a.funds.currency.key_checked()?;
        a.market.trading(mint)?;
        live(price, expiry)?;
        let key = if collection_bid {
            CoreKey::CollectionV1
        } else {
            CoreKey::AssetV1
        };
        require!(
            a.target.try_borrow_data()?.first() == Some(&(key as u8)),
            MarketError::Target
        );
        a.funds.check(a.buyer.key(), a.offer.key(), mint, true)?;
        a.funds
            .deposit(&a.buyer, &a.offer.to_account_info(), price)?;
        let terms = Offer {
            buyer: a.buyer.key(),
            target: a.target.key(),
            collection_bid,
            mint,
            price,
            expiry,
            nonce,
        };
        emit!(OfferMade {
            order: a.offer.key(),
            terms: terms.clone()
        });
        a.offer.set_inner(terms);
        Ok(())
    }
    pub fn cancel_offer(ctx: Context<WithdrawOffer>) -> Result<()> {
        let a = ctx.accounts;
        let expired = Clock::get()?.unix_timestamp >= a.offer.expiry;
        require!(
            expired || a.caller.key() == a.buyer.key(),
            MarketError::Authority
        );
        a.funds.check(
            a.buyer.key(),
            a.offer.key(),
            a.offer.mint,
            a.caller.key() != a.buyer.key(),
        )?;
        a.funds.close(
            &a.buyer,
            &a.offer.to_account_info(),
            0,
            &[&[
                b"offer",
                a.buyer.key.as_ref(),
                &a.offer.nonce.to_le_bytes(),
                &[ctx.bumps.offer],
            ]],
        )?;
        emit!(OfferCancelled {
            order: a.offer.key(),
            buyer: a.buyer.key(),
            expired
        });
        Ok(())
    }
    pub fn accept_offer<'info>(
        ctx: Context<'info, Accept<'info>>,
        expected_price: u64,
        min_proceeds: u64,
    ) -> Result<()> {
        let a = ctx.accounts;
        let order = &a.offer;
        live(order.price, order.expiry)?;
        a.market.trading(order.mint)?;
        require!(order.price == expected_price, MarketError::Price);
        require_keys_neq!(a.buyer.key(), a.seller.key(), MarketError::Authority);
        let id = a.coin.identity(a.seller.key())?;
        let target = if order.collection_bid {
            id.collection
        } else {
            a.coin.asset.key()
        };
        require_keys_eq!(order.target, target, MarketError::Target);
        a.funds.check(order.buyer, order.key(), order.mint, true)?;
        let nonce = order.nonce.to_le_bytes();
        let bump = [ctx.bumps.offer];
        let seeds: &[&[&[u8]]] = &[&[b"offer", a.buyer.key.as_ref(), &nonce, &bump]];
        a.coin
            .transfer(&a.seller, &a.seller, &a.buyer, &a.system_program, &[])?;
        let (fee, royalty) = Settlement {
            currency: &a.funds.currency,
            authority: &order.to_account_info(),
            source: a.funds.vault.as_ref(),
            recipients: ctx.remaining_accounts,
        }
        .execute(
            order.price,
            min_proceeds,
            a.seller.key(),
            &a.market.policy,
            id.royalties.as_ref(),
            seeds,
        )?;
        a.funds
            .close(&a.buyer, &order.to_account_info(), order.price, seeds)?;
        emit!(OfferAccepted {
            order: order.key(),
            asset: a.coin.asset.key(),
            buyer: order.buyer,
            seller: a.seller.key()
        });
        emit!(Sold {
            order: order.key(),
            asset: a.coin.asset.key(),
            collection: id.collection,
            design: id.design,
            seller: a.seller.key(),
            buyer: order.buyer,
            mint: order.mint,
            price: order.price,
            fee,
            royalty,
            timestamp: Clock::get()?.unix_timestamp
        });
        Ok(())
    }
}
