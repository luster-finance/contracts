#![no_std]

use pinocchio::{
    account_info::AccountInfo,
    cpi::set_return_data,
    instruction::{Seed, Signer},
    program_error::ProgramError,
    pubkey::{find_program_address, Pubkey},
    sysvars::{rent::Rent, slot_hashes::SlotHashes, Sysvar},
    ProgramResult,
};
use pinocchio_system::instructions::{Allocate, Assign, Transfer};

pinocchio::program_entrypoint!(process_instruction);
pinocchio::no_allocator!();
pinocchio::nostd_panic_handler!();

const SEED: &[u8] = b"coin-gacha-v1";
const STOCK: u8 = 32;
const RECORD_SIZE: usize = 1 + 32;
const INVENTORY_LEN: usize = 2 + STOCK as usize * RECORD_SIZE;
const SOLD_OUT: ProgramError = ProgramError::Custom(1);
const STALE_DRAW: ProgramError = ProgramError::Custom(2);

fn process_instruction(program: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [wallet, inventory, auxiliary] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !wallet.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (address, bump) = find_program_address(&[SEED], program);
    if inventory.key() != &address {
        return Err(ProgramError::InvalidSeeds);
    }
    match data {
        [10] if auxiliary.key() == &pinocchio_system::ID => {
            initialize(program, wallet, inventory, bump)
        }
        [11, expected]
            if inventory.is_owned_by(program) && inventory.data_len() == INVENTORY_LEN =>
        {
            let hashes = SlotHashes::from_account_info(auxiliary)?;
            let entry = hashes
                .get_entry(0)
                .ok_or(ProgramError::InvalidAccountData)?;
            let sample = u64::from_le_bytes(entry.hash[..8].try_into().unwrap());
            let result = assign_coin(
                &mut inventory.try_borrow_mut_data()?,
                wallet.key(),
                *expected,
                sample,
            )?;
            set_return_data(&result);
            Ok(())
        }
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn initialize(
    program: &Pubkey,
    payer: &AccountInfo,
    inventory: &AccountInfo,
    bump: u8,
) -> ProgramResult {
    if !inventory.is_owned_by(&pinocchio_system::ID) || !inventory.data_is_empty() {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    let bump_bytes = [bump];
    let seeds = [Seed::from(SEED), Seed::from(&bump_bytes)];
    let signers = [Signer::from(&seeds)];
    let rent = Rent::get()?.minimum_balance(INVENTORY_LEN);
    let top_up = rent.saturating_sub(inventory.lamports());
    if top_up > 0 {
        Transfer {
            from: payer,
            to: inventory,
            lamports: top_up,
        }
        .invoke()?;
    }
    Allocate {
        account: inventory,
        space: INVENTORY_LEN as u64,
    }
    .invoke_signed(&signers)?;
    Assign {
        account: inventory,
        owner: program,
    }
    .invoke_signed(&signers)?;
    inventory.try_borrow_mut_data()?[0] = 1;
    Ok(())
}

fn assign_coin(
    state: &mut [u8],
    recipient: &Pubkey,
    expected: u8,
    sample: u64,
) -> Result<[u8; 2], ProgramError> {
    let count = state[1];
    if count >= STOCK {
        return Err(SOLD_OUT);
    }
    if count != expected {
        return Err(STALE_DRAW);
    }
    let pick = (sample % u64::from(STOCK - count)) as usize;
    let (records, _) = state[2..].as_chunks_mut::<RECORD_SIZE>();
    let (index, record) = records
        .iter_mut()
        .enumerate()
        .filter(|(_, record)| record[0] == 0)
        .nth(pick)
        .ok_or(ProgramError::InvalidAccountData)?;
    let draw = count + 1;
    record[0] = draw;
    record[1..].copy_from_slice(recipient);
    state[1] = draw;
    Ok([draw, index as u8 + 1])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_draw_records_one_unique_whole_coin_and_stale_or_sold_out_draws_change_nothing() {
        let mut state = [0; INVENTORY_LEN];
        state[0] = 1;
        let mut seen = [false; STOCK as usize];
        for count in 0..STOCK {
            let recipient = [count + 1; 32];
            let [number, coin] = assign_coin(&mut state, &recipient, count, u64::MAX).unwrap();
            assert_eq!(number, count + 1);
            assert!(!seen[usize::from(coin - 1)]);
            seen[usize::from(coin - 1)] = true;
            let offset = 2 + usize::from(coin - 1) * RECORD_SIZE;
            assert_eq!(&state[offset + 1..offset + RECORD_SIZE], &recipient);
            let before_retry = state;
            let error = if number == STOCK {
                SOLD_OUT
            } else {
                STALE_DRAW
            };
            assert_eq!(assign_coin(&mut state, &recipient, count, 0), Err(error));
            assert_eq!(state, before_retry);
        }
        assert!(seen.into_iter().all(|assigned| assigned));
        assert_eq!(assign_coin(&mut state, &[99; 32], STOCK, 0), Err(SOLD_OUT));
    }
}
