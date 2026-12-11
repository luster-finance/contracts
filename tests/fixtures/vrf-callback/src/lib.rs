//! LiteSVM fixture. Load only at the local VRF address to schedule a result at an exact slot.
use solana_program::{
    account_info::AccountInfo,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
    program_error::ProgramError,
    pubkey,
    pubkey::Pubkey,
};

solana_program::entrypoint!(deliver);

fn deliver(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [identity, result, consumer] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if *consumer.key != pubkey!("23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf") {
        return Err(ProgramError::IncorrectProgramId);
    }
    let seeds = &[b"identity", consumer.key.as_ref()];
    let (expected, bump) = Pubkey::find_program_address(seeds, program_id);
    if *identity.key != expected {
        return Err(ProgramError::InvalidSeeds);
    }
    invoke_signed(
        &Instruction {
            program_id: *consumer.key,
            accounts: vec![
                AccountMeta::new_readonly(expected, true),
                AccountMeta::new(*result.key, false),
            ],
            data: data.to_vec(),
        },
        accounts,
        &[&[seeds[0], seeds[1], &[bump]]],
    )
}
