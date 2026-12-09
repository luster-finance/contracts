use anchor_lang::{prelude::*, system_program};
use anchor_spl::{
    associated_token::get_associated_token_address_with_program_id,
    token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use mpl_core::instructions::CreateV1CpiBuilder;
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};
use solana_sdk_ids::{ed25519_program, sysvar::instructions as instructions_sysvar};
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
        let a = ctx.accounts;
        let receipt = a.receipt.key();
        let (asset, serial) = issue_coin(
            &mut a.inventory,
            &a.recipient,
            receipt,
            &a.asset,
            ctx.bumps.asset,
            &a.core_program,
            &a.system_program,
            &request_id,
            FREE_EDITION,
        )?;
        a.receipt.set_inner(DrawReceipt {
            recipient: a.recipient.key(),
            request_id,
            asset,
            serial,
        });
        Ok(())
    }

    /// Creates the paid inventory and its quote settings. Only the program upgrade authority may call it.
    pub fn initialize_paid(
        ctx: Context<InitializePaid>,
        quote_signer: Pubkey,
        treasury: Pubkey,
    ) -> Result<()> {
        ctx.accounts.config.set_inner(PaidConfig {
            admin: ctx.accounts.admin.key(),
            quote_signer,
            treasury,
        });
        ctx.accounts.inventory.available = u32::MAX;
        Ok(())
    }

    /// Rotates the quote signing key or the treasury wallet.
    pub fn update_paid_config(
        ctx: Context<UpdatePaidConfig>,
        quote_signer: Pubkey,
        treasury: Pubkey,
    ) -> Result<()> {
        let config = &mut ctx.accounts.config;
        config.quote_signer = quote_signer;
        config.treasury = treasury;
        Ok(())
    }

    /// Pays a signed quote and draws from the paid inventory in one instruction.
    /// The instruction immediately before this one must be an Ed25519 verification of `quote`.
    pub fn draw_paid(ctx: Context<DrawPaid>, request_id: [u8; 16], quote: Vec<u8>) -> Result<()> {
        let a = ctx.accounts;
        let quote = validate_quote(
            &quote,
            crate::ID,
            a.buyer.key(),
            request_id,
            &a.config,
            &a.instructions,
        )?;
        pay(
            &a.buyer,
            &a.treasury,
            &a.system_program,
            a.payment_mint.as_deref(),
            a.buyer_token.as_deref(),
            a.treasury_token.as_deref_mut(),
            a.token_program.as_ref(),
            &quote,
        )?;

        let receipt = a.receipt.key();
        let (asset, serial) = issue_coin(
            &mut a.inventory,
            &a.buyer,
            receipt,
            &a.asset,
            ctx.bumps.asset,
            &a.core_program,
            &a.system_program,
            &request_id,
            PAID_EDITION,
        )?;
        a.receipt.set_inner(PaidReceipt {
            buyer: a.buyer.key(),
            request_id,
            asset,
            serial,
            payment_mint: quote.mint,
            amount: quote.amount,
        });
        Ok(())
    }
}

struct Edition {
    name: &'static str,
    series: &'static str,
}

const FREE_EDITION: Edition = Edition {
    name: "Luster Demo Coin V2",
    series: "Demo V2",
};
const PAID_EDITION: Edition = Edition {
    name: "Luster Demo Coin V2 Paid",
    series: "Demo V2 Paid",
};

/// Assigns one remaining serial from `inventory` and creates its Core NFT owned by `recipient`.
#[allow(clippy::too_many_arguments)]
fn issue_coin<'info>(
    inventory: &mut Account<'info, Inventory>,
    recipient: &Signer<'info>,
    receipt: Pubkey,
    asset: &UncheckedAccount<'info>,
    asset_bump: u8,
    core_program: &UncheckedAccount<'info>,
    system_program: &Program<'info, System>,
    request_id: &[u8; 16],
    edition: Edition,
) -> Result<(Pubkey, u8)> {
    let available = inventory.available;
    require!(available != 0, DrawError::SoldOut);

    let hash = hashv(&[
        &Clock::get()?.slot.to_le_bytes(),
        recipient.key().as_ref(),
        request_id,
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
    let Edition { name, series } = edition;
    let name = format!("{name} #{serial:02}");
    let metadata = format!(
        r#"{{"name":"{name}","symbol":"LDEMO","description":"Fictional Devnet collectible. Coin artwork by Twemoji (CC BY 4.0).","image":"{COIN_IMAGE}","category":"image","properties":{{"category":"image"}},"attributes":[{{"trait_type":"Series","value":"{series}"}},{{"trait_type":"Serial","value":{serial}}}]}}"#
    );
    let uri = format!("data:application/json;base64,{}", STANDARD.encode(metadata));
    CreateV1CpiBuilder::new(&core_program.to_account_info())
        .asset(&asset.to_account_info())
        .payer(&recipient.to_account_info())
        .owner(Some(&recipient.to_account_info()))
        .update_authority(Some(&inventory.to_account_info()))
        .system_program(&system_program.to_account_info())
        .name(name)
        .uri(uri)
        .invoke_signed(&[&[b"asset", receipt.as_ref(), &[asset_bump]]])?;

    inventory.available &= !(1u32 << index);
    Ok((asset.key(), serial as u8))
}

/// Byte length of a signed price quote.
pub const QUOTE_LEN: usize = 168;
/// First eight bytes of every quote.
pub const QUOTE_TAG: &[u8; 8] = b"LUSQUOT1";
/// Quote mint that selects a direct lamport transfer instead of an SPL transfer.
pub const NATIVE_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");

/// Fixed little-endian quote layout signed by the registered quote key.
pub struct Quote<'a> {
    bytes: &'a [u8],
    program: Pubkey,
    buyer: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    treasury: Pubkey,
    expires_at: i64,
    request_id: [u8; 16],
}

impl<'a> Quote<'a> {
    fn parse(bytes: &'a [u8]) -> Result<Self> {
        require!(
            bytes.len() == QUOTE_LEN && &bytes[..8] == QUOTE_TAG,
            DrawError::MalformedQuote
        );
        let key = |at: usize| Pubkey::new_from_array(bytes[at..at + 32].try_into().unwrap());
        Ok(Self {
            bytes,
            program: key(8),
            buyer: key(40),
            mint: key(72),
            amount: u64::from_le_bytes(bytes[104..112].try_into().unwrap()),
            treasury: key(112),
            expires_at: i64::from_le_bytes(bytes[144..152].try_into().unwrap()),
            request_id: bytes[152..168].try_into().unwrap(),
        })
    }
}

pub fn validate_quote<'a>(
    quote: &'a [u8],
    program: Pubkey,
    buyer: Pubkey,
    request_id: [u8; 16],
    config: &PaidConfig,
    instructions: &AccountInfo,
) -> Result<Quote<'a>> {
    let quote = Quote::parse(quote)?;
    verify_quote_signature(instructions, &config.quote_signer, quote.bytes)?;
    require_keys_eq!(quote.program, program, DrawError::WrongProgram);
    require_keys_eq!(quote.buyer, buyer, DrawError::WrongBuyer);
    require!(quote.request_id == request_id, DrawError::WrongRequest);
    require_keys_eq!(quote.treasury, config.treasury, DrawError::WrongTreasury);
    require!(quote.amount > 0, DrawError::InsufficientPayment);
    require!(
        Clock::get()?.unix_timestamp <= quote.expires_at,
        DrawError::QuoteExpired
    );
    Ok(quote)
}

/// Requires the previous top-level instruction to be a single Ed25519 verification of `quote`
/// by `signer`, with the key, signature and message stored inside that instruction.
fn verify_quote_signature(sysvar: &AccountInfo, signer: &Pubkey, quote: &[u8]) -> Result<()> {
    let current = load_current_index_checked(sysvar)? as usize;
    require!(current > 0, DrawError::MissingQuoteSignature);
    let ix = load_instruction_at_checked(current - 1, sysvar)?;
    require!(
        ix.program_id == ed25519_program::ID,
        DrawError::MissingQuoteSignature
    );
    let data = ix.data.as_slice();
    // Header: signature count, padding, then one Ed25519SignatureOffsets of seven u16 values.
    require!(
        data.len() >= 16 && data[0] == 1,
        DrawError::InvalidQuoteSignature
    );
    let field = |n: usize| u16::from_le_bytes([data[2 + 2 * n], data[3 + 2 * n]]) as usize;
    let (signature_at, public_key_at, message_at, message_len) =
        (field(0), field(2), field(4), field(5));
    let here = u16::MAX as usize;
    require!(
        field(1) == here && field(3) == here && field(6) == here,
        DrawError::InvalidQuoteSignature
    );
    let slice = |at: usize, len: usize| data.get(at..at.checked_add(len)?);
    require!(
        slice(signature_at, 64).is_some(),
        DrawError::InvalidQuoteSignature
    );
    require!(
        slice(public_key_at, 32) == Some(signer.as_ref()),
        DrawError::WrongQuoteSigner
    );
    require!(
        message_len == quote.len() && slice(message_at, message_len) == Some(quote),
        DrawError::QuoteMismatch
    );
    Ok(())
}

/// Moves the quoted amount from the buyer to the configured treasury.
#[allow(clippy::too_many_arguments)]
pub fn pay<'info>(
    buyer: &Signer<'info>,
    treasury: &UncheckedAccount<'info>,
    system: &Program<'info, System>,
    payment_mint: Option<&InterfaceAccount<'info, Mint>>,
    buyer_token: Option<&InterfaceAccount<'info, TokenAccount>>,
    treasury_token: Option<&mut InterfaceAccount<'info, TokenAccount>>,
    token_program: Option<&Interface<'info, TokenInterface>>,
    quote: &Quote,
) -> Result<()> {
    if quote.mint == NATIVE_MINT {
        require!(
            payment_mint.is_none()
                && buyer_token.is_none()
                && treasury_token.is_none()
                && token_program.is_none(),
            DrawError::WrongMint
        );
        return system_program::transfer(
            CpiContext::new(
                system.key(),
                system_program::Transfer {
                    from: buyer.to_account_info(),
                    to: treasury.to_account_info(),
                },
            ),
            quote.amount,
        );
    }
    let (Some(mint), Some(from), Some(to), Some(token_program)) =
        (payment_mint, buyer_token, treasury_token, token_program)
    else {
        return err!(DrawError::WrongMint);
    };
    require_keys_eq!(mint.key(), quote.mint, DrawError::WrongMint);
    require_keys_eq!(from.mint, quote.mint, DrawError::WrongMint);
    require_keys_eq!(to.mint, quote.mint, DrawError::WrongMint);
    require_keys_eq!(
        *mint.to_account_info().owner,
        token_program.key(),
        DrawError::WrongMint
    );
    require_keys_eq!(
        to.key(),
        get_associated_token_address_with_program_id(
            &treasury.key(),
            &quote.mint,
            &token_program.key()
        ),
        DrawError::WrongTreasury
    );
    let before = to.amount;
    token_interface::transfer_checked(
        CpiContext::new(
            token_program.key(),
            TransferChecked {
                from: from.to_account_info(),
                mint: mint.to_account_info(),
                to: to.to_account_info(),
                authority: buyer.to_account_info(),
            },
        ),
        quote.amount,
        mint.decimals,
    )?;
    to.reload()?;
    require!(
        to.amount.saturating_sub(before) >= quote.amount,
        DrawError::InsufficientPayment
    );
    Ok(())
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

#[derive(Accounts)]
pub struct InitializePaid<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, seeds = [b"paid-config"], bump, space = 8 + PaidConfig::INIT_SPACE)]
    pub config: Account<'info, PaidConfig>,
    #[account(init, payer = admin, seeds = [b"paid-inventory"], bump, space = 8 + Inventory::INIT_SPACE)]
    pub inventory: Account<'info, Inventory>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, program::CoinDraw>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ DrawError::Unauthorized)]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdatePaidConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"paid-config"], bump, has_one = admin @ DrawError::Unauthorized)]
    pub config: Account<'info, PaidConfig>,
}

#[derive(Accounts)]
#[instruction(request_id: [u8; 16])]
pub struct DrawPaid<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(seeds = [b"paid-config"], bump)]
    pub config: Box<Account<'info, PaidConfig>>,
    #[account(mut, seeds = [b"paid-inventory"], bump)]
    pub inventory: Account<'info, Inventory>,
    #[account(init, payer = buyer, seeds = [b"paid-receipt", buyer.key().as_ref(), &request_id],
        bump, space = 8 + PaidReceipt::INIT_SPACE)]
    pub receipt: Box<Account<'info, PaidReceipt>>,
    /// CHECK: The Core CPI creates this request-specific asset PDA.
    #[account(mut, seeds = [b"asset", receipt.key().as_ref()], bump)]
    pub asset: UncheckedAccount<'info>,
    /// CHECK: Receives lamports for SOL quotes and owns the treasury ATA for SPL quotes.
    #[account(mut, address = config.treasury @ DrawError::WrongTreasury)]
    pub treasury: UncheckedAccount<'info>,
    /// Required only for SPL quotes.
    pub payment_mint: Option<Box<InterfaceAccount<'info, Mint>>>,
    /// Buyer's source token account. Required only for SPL quotes.
    #[account(mut)]
    pub buyer_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    /// Treasury's associated token account. Required only for SPL quotes.
    #[account(mut)]
    pub treasury_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    pub token_program: Option<Interface<'info, TokenInterface>>,
    /// CHECK: The instructions sysvar holding the preceding Ed25519 verification.
    #[account(address = instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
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

#[account]
#[derive(InitSpace)]
pub struct PaidConfig {
    pub admin: Pubkey,
    pub quote_signer: Pubkey,
    pub treasury: Pubkey,
}

#[account]
#[derive(InitSpace)]
pub struct PaidReceipt {
    pub buyer: Pubkey,
    pub request_id: [u8; 16],
    pub asset: Pubkey,
    pub serial: u8,
    pub payment_mint: Pubkey,
    pub amount: u64,
}

#[error_code]
pub enum DrawError {
    #[msg("All 32 coins have been drawn")]
    SoldOut,
    #[msg("Signer is not the paid draw admin")]
    Unauthorized,
    #[msg("Quote must be 168 bytes starting with LUSQUOT1")]
    MalformedQuote,
    #[msg("The previous instruction must verify the quote with Ed25519")]
    MissingQuoteSignature,
    #[msg("Ed25519 instruction must hold one inline signature")]
    InvalidQuoteSignature,
    #[msg("Quote was not signed by the registered quote key")]
    WrongQuoteSigner,
    #[msg("Signed message differs from the quote argument")]
    QuoteMismatch,
    #[msg("Quote is for another program")]
    WrongProgram,
    #[msg("Quote is for another buyer")]
    WrongBuyer,
    #[msg("Quote is for another request ID")]
    WrongRequest,
    #[msg("Payment destination is not the configured treasury")]
    WrongTreasury,
    #[msg("Payment mint or token accounts do not match the quote")]
    WrongMint,
    #[msg("Quote has expired")]
    QuoteExpired,
    #[msg("Treasury received less than the quoted amount")]
    InsufficientPayment,
}
