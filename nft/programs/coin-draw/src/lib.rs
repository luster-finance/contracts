use anchor_lang::prelude::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use mpl_core::instructions::CreateV1CpiBuilder;
use solana_sha256_hasher::hashv;

declare_id!("8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2");

const COIN_IMAGE: &str = "https://cdn.jsdelivr.net/gh/jdecked/twemoji@50c7abfe6813680455781862f7b34305cd1eb9f5/assets/72x72/1fa99.png";

#[program]
pub mod coin_draw {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>) -> Result<()> {
        ctx.accounts.inventory.available = u32::MAX;
        Ok(())
    }

    pub fn draw(ctx: Context<Draw>, request_id: [u8; 16]) -> Result<()> {
        let inventory = &mut ctx.accounts.inventory;
        let available = inventory.available;
        require!(available != 0, DrawError::SoldOut);

        let recipient = ctx.accounts.recipient.key();
        let hash = hashv(&[
            &Clock::get()?.slot.to_le_bytes(),
            recipient.as_ref(),
            &request_id,
            &available.to_le_bytes(),
        ]);
        // Anyone can predict or grind this demo draw. Never use it for prizes of value.
        let rank =
            u32::from_le_bytes(hash.to_bytes()[..4].try_into().unwrap()) % available.count_ones();
        let index = (0..32)
            .filter(|i| available & (1u32 << i) != 0)
            .nth(rank as usize)
            .ok_or(DrawError::SoldOut)?;
        let serial = index + 1;
        let name = format!("Luster Demo Coin V2 #{serial:02}");
        let metadata = format!(
            r#"{{"name":"{name}","symbol":"LDEMO","description":"Fictional Devnet collectible. Coin artwork by Twemoji (CC BY 4.0).","image":"{COIN_IMAGE}","category":"image","properties":{{"category":"image"}},"attributes":[{{"trait_type":"Series","value":"Demo V2"}},{{"trait_type":"Serial","value":{serial}}}]}}"#
        );
        let uri = format!("data:application/json;base64,{}", STANDARD.encode(metadata));
        let receipt = ctx.accounts.receipt.key();
        CreateV1CpiBuilder::new(&ctx.accounts.core_program.to_account_info())
            .asset(&ctx.accounts.asset.to_account_info())
            .payer(&ctx.accounts.recipient.to_account_info())
            .owner(Some(&ctx.accounts.recipient.to_account_info()))
            .update_authority(Some(&inventory.to_account_info()))
            .system_program(&ctx.accounts.system_program.to_account_info())
            .name(name)
            .uri(uri)
            .invoke_signed(&[&[b"asset", receipt.as_ref(), &[ctx.bumps.asset]]])?;

        inventory.available &= !(1u32 << index);
        ctx.accounts.receipt.set_inner(DrawReceipt {
            recipient,
            request_id,
            asset: ctx.accounts.asset.key(),
            serial,
        });
        Ok(())
    }
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, seeds = [b"inventory"], bump, space = 8 + Inventory::INIT_SPACE)]
    pub inventory: Account<'info, Inventory>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(request_id: [u8; 16])]
pub struct Draw<'info> {
    #[account(mut)]
    pub recipient: Signer<'info>,
    #[account(mut, seeds = [b"inventory"], bump)]
    pub inventory: Account<'info, Inventory>,
    #[account(init, payer = recipient, seeds = [b"receipt", recipient.key().as_ref(), &request_id],
        bump, space = 8 + DrawReceipt::INIT_SPACE)]
    pub receipt: Account<'info, DrawReceipt>,
    /// CHECK: The Core CPI creates this request-specific asset PDA.
    #[account(mut, seeds = [b"asset", receipt.key().as_ref()], bump)]
    pub asset: UncheckedAccount<'info>,
    /// CHECK: Only the executable Metaplex Core program may issue this NFT.
    #[account(address = mpl_core::ID, executable)]
    pub core_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[account]
#[derive(InitSpace)]
pub struct Inventory {
    pub available: u32,
}

#[account]
#[derive(InitSpace)]
pub struct DrawReceipt {
    pub recipient: Pubkey,
    pub request_id: [u8; 16],
    pub asset: Pubkey,
    pub serial: u8,
}

#[error_code]
pub enum DrawError {
    #[msg("All 32 coins have been drawn")]
    SoldOut,
}
