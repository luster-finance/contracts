#![no_std]

use pinocchio::{
    account_info::AccountInfo,
    instruction::{Seed, Signer},
    program_error::ProgramError,
    pubkey::{find_program_address, Pubkey},
    sysvars::{rent::Rent, Sysvar},
    ProgramResult,
};
use pinocchio_system::instructions as system;
use pinocchio_token::{
    instructions::{AuthorityType, Burn, MintTo, SetAuthority, Transfer},
    state::{Mint, TokenAccount},
};

pinocchio::program_entrypoint!(process_instruction);
pinocchio::no_allocator!();
pinocchio::nostd_panic_handler!();

const ATA_PROGRAM: Pubkey =
    pinocchio_pubkey::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SHARES: u64 = 1_000_000;
const STATE_LEN: usize = 33;
const LOCKED: u8 = 1;
const REDEEMED: u8 = 2;

fn check_token(account: &AccountInfo, owner: &Pubkey, mint: &Pubkey) -> ProgramResult {
    let token = TokenAccount::from_account_info(account)?;
    if token.owner() != owner || token.mint() != mint {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}

fn process_instruction(program: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [wallet, nft, vault, escrow, shares, wallet_nft, wallet_shares, token, tail @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let lock = match (data, tail) {
        ([0], [sys]) if sys.key() == &pinocchio_system::ID => true,
        ([1], []) => false,
        _ => return Err(ProgramError::InvalidInstructionData),
    };
    if !wallet.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if token.key() != &pinocchio_token::ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let (address, bump) = find_program_address(&[b"vault", nft.key()], program);
    let (custody, _) = find_program_address(&[&address, token.key(), nft.key()], &ATA_PROGRAM);
    if vault.key() != &address || escrow.key() != &custody || wallet.key() == vault.key() {
        return Err(ProgramError::InvalidSeeds);
    }
    check_token(wallet_nft, wallet.key(), nft.key())?;
    check_token(wallet_shares, wallet.key(), shares.key())?;
    check_token(escrow, vault.key(), nft.key())?;

    let bump_seed = [bump];
    let seeds = [
        Seed::from(b"vault"),
        Seed::from(nft.key()),
        Seed::from(&bump_seed),
    ];
    let signers = [Signer::from(&seeds)];
    if lock {
        if !vault.is_owned_by(&pinocchio_system::ID) || !vault.data_is_empty() {
            return Err(ProgramError::AccountAlreadyInitialized);
        }
        {
            let mint = Mint::from_account_info(nft)?;
            if !mint.is_initialized()
                || mint.decimals() != 0
                || mint.supply() != 1
                || mint.has_mint_authority()
                || mint.has_freeze_authority()
            {
                return Err(ProgramError::InvalidAccountData);
            }
            let ft = Mint::from_account_info(shares)?;
            if !ft.is_initialized()
                || ft.decimals() != 0
                || ft.supply() != 0
                || ft.mint_authority() != Some(vault.key())
                || ft.has_freeze_authority()
            {
                return Err(ProgramError::InvalidAccountData);
            }
        }
        // Accept rent already donated to this predictable address.
        let top_up = Rent::get()?
            .minimum_balance(STATE_LEN)
            .saturating_sub(vault.lamports());
        if top_up > 0 {
            system::Transfer {
                from: wallet,
                to: vault,
                lamports: top_up,
            }
            .invoke()?;
        }
        system::Allocate {
            account: vault,
            space: STATE_LEN as u64,
        }
        .invoke_signed(&signers)?;
        system::Assign {
            account: vault,
            owner: program,
        }
        .invoke_signed(&signers)?;
        Transfer {
            from: wallet_nft,
            to: escrow,
            authority: wallet,
            amount: 1,
        }
        .invoke()?;
        MintTo {
            mint: shares,
            account: wallet_shares,
            mint_authority: vault,
            amount: SHARES,
        }
        .invoke_signed(&signers)?;
        SetAuthority {
            account: shares,
            authority: vault,
            authority_type: AuthorityType::MintTokens,
            new_authority: None,
        }
        .invoke_signed(&signers)?;
        let mut state = vault.try_borrow_mut_data()?;
        state[0] = LOCKED;
        state[1..].copy_from_slice(shares.key());
    } else {
        if !vault.is_owned_by(program) || vault.data_len() != STATE_LEN {
            return Err(ProgramError::InvalidAccountData);
        }
        {
            let state = vault.try_borrow_data()?;
            if state[0] != LOCKED || state[1..] != *shares.key() {
                return Err(ProgramError::InvalidAccountData);
            }
        }
        Burn {
            account: wallet_shares,
            mint: shares,
            authority: wallet,
            amount: SHARES,
        }
        .invoke()?;
        Transfer {
            from: escrow,
            to: wallet_nft,
            authority: vault,
            amount: 1,
        }
        .invoke_signed(&signers)?;
        vault.try_borrow_mut_data()?[0] = REDEEMED;
    }
    Ok(())
}
