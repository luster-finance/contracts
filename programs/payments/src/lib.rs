use anchor_lang::{prelude::*, system_program};
use anchor_spl::{
    associated_token::get_associated_token_address_with_program_id,
    token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked},
};
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};
use solana_sdk_ids::ed25519_program;

declare_id!("8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2");

#[program]
pub mod payments {
    use super::*;

    /// Creates the quote settings. Only the program upgrade authority may call it.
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
}

/// Byte length of a signed price quote.
pub const QUOTE_LEN: usize = 168;
/// First eight bytes of every quote.
pub const QUOTE_TAG: &[u8; 8] = b"LUSQUOTE";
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
pub fn verify_quote_signature(sysvar: &AccountInfo, signer: &Pubkey, quote: &[u8]) -> Result<()> {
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
    treasury: &AccountInfo<'info>,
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
pub struct InitializePaid<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, seeds = [b"paid-config"], bump, space = 8 + PaidConfig::INIT_SPACE)]
    pub config: Account<'info, PaidConfig>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, program::Payments>,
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

#[account]
#[derive(InitSpace)]
pub struct PaidConfig {
    pub admin: Pubkey,
    pub quote_signer: Pubkey,
    pub treasury: Pubkey,
}

#[error_code]
pub enum DrawError {
    #[msg("Signer is not the paid draw admin")]
    Unauthorized = 1,
    #[msg("Quote must be 168 bytes starting with LUSQUOTE")]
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
