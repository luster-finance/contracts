use crate::ecvrf::{request, EcvrfConfig, EcvrfRecord, RequestEcvrf, RequestEcvrfBumps};
use crate::machine::{Machine, Policy, Ticket, TIERS};
use crate::{InventoryError, Pool, SIZE};
use anchor_lang::prelude::*;
use payments::PaidConfig;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

static SLOT: AtomicU64 = AtomicU64::new(0);
static TIMEOUT: AtomicU64 = AtomicU64::new(0);

fn clock() -> std::result::Result<Clock, ProgramError> {
    Ok(Clock {
        slot: SLOT.load(Relaxed),
        ..Clock::default()
    })
}

fn expected_deadline() -> u128 {
    u128::from(SLOT.load(Relaxed)) + u128::from(TIMEOUT.load(Relaxed))
}

fn observe_deadline(weighted: bool, _: &[u8; 32], ticket: &Ticket) -> [u8; 32] {
    let expected = expected_deadline();
    kani::assert(
        u128::from(ticket.deadline_slot) == expected,
        "ticket deadline is exact",
    );
    kani::cover!(
        !weighted && expected == u128::from(u64::MAX),
        "last fixed deadline"
    );
    kani::cover!(
        weighted && expected == u128::from(u64::MAX),
        "last weighted deadline"
    );
    // This call receives the ticket after the deadline write and before quote validation or CPI.
    kani::assume(false);
    [0; 32]
}

// The longest loop compares the 32 bytes of a key. A loop that runs longer fails the proof.
#[kani::proof]
#[kani::unwind(33)]
#[kani::stub(<Clock as SolanaSysvar>::get, clock)]
#[kani::stub(crate::ecvrf::snapshot, observe_deadline)]
fn ticket_deadline_arithmetic() {
    let slot: u64 = kani::any();
    let weighted: bool = kani::any();
    let machine_timeout: u64 = kani::any();
    kani::assume((10..=256).contains(&machine_timeout));
    SLOT.store(slot, Relaxed);
    TIMEOUT.store(if weighted { machine_timeout } else { 96 }, Relaxed);

    // The handler receives already-deserialized accounts. The backing data here supplies
    // account owners and IDs. It does not model Anchor's instruction constraints.
    let pool_key = Pubkey::new_from_array([1; 32]);
    let ticket_key = Pubkey::new_from_array([2; 32]);
    let system_key = System::id();
    let mut pool_lamports = 1;
    let mut ticket_lamports = 1;
    let mut paid_lamports = 1;
    let mut system_lamports = 1;
    let mut pool_data = [0; 8 + Pool::INIT_SPACE + Machine::INIT_SPACE];
    let mut ticket_data =
        [0; 8 + Ticket::INIT_SPACE + EcvrfConfig::INIT_SPACE + EcvrfRecord::INIT_SPACE];
    let mut paid_data = [0; 8 + PaidConfig::INIT_SPACE];
    let mut system_data = [];
    let pool_info = AccountInfo::new(
        &pool_key,
        false,
        true,
        &mut pool_lamports,
        &mut pool_data,
        &crate::ID,
        false,
    );
    let ticket_info = AccountInfo::new(
        &ticket_key,
        true,
        true,
        &mut ticket_lamports,
        &mut ticket_data,
        &crate::ID,
        false,
    );
    let paid_info = AccountInfo::new(
        &pool_key,
        false,
        false,
        &mut paid_lamports,
        &mut paid_data,
        &payments::ID,
        false,
    );
    let system_info = AccountInfo::new(
        &system_key,
        false,
        false,
        &mut system_lamports,
        &mut system_data,
        &system_key,
        true,
    );
    let (inventory, config, machine) = if weighted {
        let policy = Policy {
            weights: [1; TIERS],
            buyback_bps: 0,
            timeout_slots: machine_timeout,
        };
        let mut machine = super::inventory::empty_machine(policy, 0);
        machine.insert(0, 0, 1).unwrap();
        let mut account: Account<Machine> = Account::try_from_unchecked(&pool_info).unwrap();
        account.set_inner(machine);
        (None, None, Some(Box::new(account)))
    } else {
        let mut account: Account<Pool> = Account::try_from_unchecked(&pool_info).unwrap();
        account.set_inner(Pool {
            admin: Pubkey::default(),
            seeded: SIZE,
            settled: 0,
            root: [0; 32],
            available: 1,
            queue: vec![],
        });
        (
            Some(Box::new(account)),
            Some(Box::new(Account::try_from_unchecked(&paid_info).unwrap())),
            None,
        )
    };
    let mut accounts = RequestEcvrf {
        buyer: Signer::try_from(&ticket_info).unwrap(),
        receipt: Box::new(Account::try_from_unchecked(&ticket_info).unwrap()),
        record: Box::new(Account::try_from_unchecked(&ticket_info).unwrap()),
        ecvrf_config: Account::try_from_unchecked(&ticket_info).unwrap(),
        instructions: UncheckedAccount::try_from(&ticket_info),
        inventory,
        config,
        machine,
        payment_mint: None,
        buyer_token: None,
        escrow_token: None,
        token_program: None,
        system_program: Program::try_from(&system_info).unwrap(),
    };
    let result = request(
        Context::new(&crate::ID, &mut accounts, &[], RequestEcvrfBumps::default()),
        pool_key,
        [0; 16],
        vec![],
    );
    let overflow = expected_deadline() > u128::from(u64::MAX)
        && result == Err(InventoryError::Overflow.into());
    kani::assert(
        overflow,
        "request rejects only overflowing deadlines before observation",
    );
    kani::cover!(!weighted && overflow, "fixed admission deadline overflow");
    kani::cover!(weighted && overflow, "weighted admission deadline overflow");
}
