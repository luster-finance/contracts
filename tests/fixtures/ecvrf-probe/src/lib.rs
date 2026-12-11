use solana_account_info::AccountInfo;
use solana_ecvrf::{Proof, PublicKey};
use solana_program_entrypoint::{entrypoint, ProgramResult};
use solana_program_error::ProgramError;
use solana_pubkey::Pubkey;

entrypoint!(verify);

fn verify(_program_id: &Pubkey, _accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (key, data) = data
        .split_first_chunk::<32>()
        .ok_or(ProgramError::InvalidInstructionData)?;
    let (proof, data) = data
        .split_first_chunk::<80>()
        .ok_or(ProgramError::InvalidInstructionData)?;
    let (beta, alpha) = data
        .split_first_chunk::<64>()
        .ok_or(ProgramError::InvalidInstructionData)?;
    let output = Proof(*proof)
        .verify(&PublicKey(*key), alpha)
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    if &output != beta {
        return Err(ProgramError::InvalidInstructionData);
    }
    Ok(())
}
