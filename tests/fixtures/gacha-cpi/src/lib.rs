use solana_account_info::AccountInfo;
use solana_cpi::invoke;
use solana_instruction::{AccountMeta, Instruction};
use solana_program_entrypoint::{entrypoint, ProgramResult};
use solana_program_error::ProgramError;
use solana_pubkey::Pubkey;

const GACHA: Pubkey = Pubkey::from_str_const("GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6");
const CLAIM: [u8; 8] = [69, 112, 250, 167, 37, 156, 200, 30];
const REFUND: [u8; 8] = [147, 89, 91, 157, 222, 242, 157, 214];
const CLOSE: [u8; 8] = [34, 84, 235, 88, 14, 133, 50, 90];

entrypoint!(run);

fn run(_program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (program, forwarded) = accounts
        .split_last()
        .ok_or(ProgramError::NotEnoughAccountKeys)?;
    if *program.key != GACHA || ![CLAIM, REFUND, CLOSE].iter().any(|tag| data == tag) {
        return Err(ProgramError::InvalidInstructionData);
    }
    let accounts_meta = forwarded
        .iter()
        .map(|account| AccountMeta {
            pubkey: *account.key,
            is_signer: account.is_signer,
            is_writable: account.is_writable,
        })
        .collect();
    invoke(
        &Instruction {
            program_id: GACHA,
            accounts: accounts_meta,
            data: data.to_vec(),
        },
        accounts,
    )
}
