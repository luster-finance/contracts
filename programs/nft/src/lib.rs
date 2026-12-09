use anchor_lang::prelude::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use mpl_core::instructions::CreateV1CpiBuilder;

declare_id!("4DKuZt1wUe9Y3scQh5MiC21jbk546FzGmfcJAAcPTkh8");

const GACHA_ID: Pubkey = pubkey!("8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2");
const COIN_IMAGE: &str = "https://cdn.jsdelivr.net/gh/jdecked/twemoji@50c7abfe6813680455781862f7b34305cd1eb9f5/assets/72x72/1fa99.png";

#[program]
pub mod coin_nft {
    use super::*;

    /// Issues one V2 Core asset with the asset PDA signature forwarded by the draw program.
    pub fn issue(
        ctx: Context<Issue>,
        edition: Edition,
        serial: u8,
        request_id: [u8; 16],
    ) -> Result<()> {
        let a = ctx.accounts;
        let receipt = Pubkey::find_program_address(
            &[
                edition.receipt_seed(),
                a.recipient.key.as_ref(),
                &request_id,
            ],
            &GACHA_ID,
        )
        .0;
        let asset = Pubkey::find_program_address(&[b"asset", receipt.as_ref()], &GACHA_ID).0;
        require_keys_eq!(a.asset.key(), asset);
        let inventory = Pubkey::find_program_address(&[edition.inventory_seed()], &GACHA_ID).0;
        require_keys_eq!(a.inventory.key(), inventory);
        require!((1..=32).contains(&serial), NftError::InvalidSerial);
        create_core_coin(
            a.asset.as_ref(),
            a.recipient.as_ref(),
            a.inventory.as_ref(),
            a.core_program.as_ref(),
            a.system_program.as_ref(),
            edition,
            serial,
            &[],
        )
    }
}

#[derive(Accounts)]
pub struct Issue<'info> {
    #[account(mut)]
    pub recipient: Signer<'info>,
    #[account(mut)]
    pub asset: Signer<'info>,
    /// CHECK: Canonical V2 inventory for this edition, verified in issue.
    pub inventory: UncheckedAccount<'info>,
    /// CHECK: The executable Core program creates and owns the asset account.
    #[account(address = mpl_core::ID, executable)]
    pub core_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub enum Edition {
    Free,
    Paid,
}

impl Edition {
    fn receipt_seed(self) -> &'static [u8] {
        match self {
            Self::Free => b"receipt",
            Self::Paid => b"paid-receipt",
        }
    }
    fn inventory_seed(self) -> &'static [u8] {
        match self {
            Self::Free => b"inventory",
            Self::Paid => b"paid-inventory",
        }
    }
}

/// The original draw account list calls this directly with its asset PDA signer seeds.
#[allow(clippy::too_many_arguments)]
pub fn create_core_coin<'info>(
    asset: &AccountInfo<'info>,
    recipient: &AccountInfo<'info>,
    inventory: &AccountInfo<'info>,
    core_program: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    edition: Edition,
    serial: u8,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    let (name, series) = match edition {
        Edition::Free => ("Luster Demo Coin V2", "Demo V2"),
        Edition::Paid => ("Luster Demo Coin V2 Paid", "Demo V2 Paid"),
    };
    let name = format!("{name} #{serial:02}");
    let metadata = format!(
        r#"{{"name":"{name}","symbol":"LDEMO","description":"Fictional Devnet collectible. Coin artwork by Twemoji (CC BY 4.0).","image":"{COIN_IMAGE}","category":"image","properties":{{"category":"image"}},"attributes":[{{"trait_type":"Series","value":"{series}"}},{{"trait_type":"Serial","value":{serial}}}]}}"#
    );
    let uri = format!("data:application/json;base64,{}", STANDARD.encode(metadata));
    CreateV1CpiBuilder::new(core_program)
        .asset(asset)
        .payer(recipient)
        .owner(Some(recipient))
        .update_authority(Some(inventory))
        .system_program(system_program)
        .name(name)
        .uri(uri)
        .invoke_signed(signer_seeds)?;

    Ok(())
}

#[error_code]
pub enum NftError {
    #[msg("V2 serial must be between 1 and 32")]
    InvalidSerial,
}
