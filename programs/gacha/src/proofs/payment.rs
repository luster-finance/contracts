use super::inventory::{machine_with_one_prize, no_error_name, no_error_text, pending_ticket};
use super::selection::{any_serial_in_stock, Hash};
use crate::close_ticket::{close, CloseEcvrfTicket, CloseEcvrfTicketBumps, EcvrfTicketClosed};
use crate::ecvrf::{
    refund, settle, EcvrfDelivered, EcvrfRecord, EcvrfSettlement, RefundEcvrf, RefundEcvrfBumps,
    SettleEcvrf, SettleEcvrfBumps,
};
use crate::events::{DrawFulfilled, DrawRefunded, PaymentClaimed};
use crate::machine::{Machine, Prize, Ticket, TicketState, TIERS};
use crate::machine_accounts::{ClaimPayment, ClaimPaymentBumps, CoreAsset};
use crate::tickets::claim;
use crate::{InventoryError, Pool, FULL, SIZE};
use anchor_lang::prelude::*;
use anchor_lang::solana_program::{entrypoint::ProgramResult, instruction::Instruction};
use anchor_spl::token_interface::{CloseAccount, TransferChecked};
use payments::NATIVE_MINT;
use solana_ecvrf::{Output, Proof, PublicKey};
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering::Relaxed};

const TICKET: Pubkey = Pubkey::new_from_array([1; 32]);
const POOL: Pubkey = Pubkey::new_from_array([2; 32]);
const RECORD: Pubkey = Pubkey::new_from_array([3; 32]);
const DERIVED: Pubkey = Pubkey::new_from_array([4; 32]);
const OTHER: Pubkey = Pubkey::new_from_array([5; 32]);

const TICKET_LEN: usize = 8 + Ticket::INIT_SPACE;
const RECORD_LEN: usize = 8 + EcvrfRecord::INIT_SPACE;
const PRIZE_LEN: usize = 8 + Prize::INIT_SPACE;
// Room for either pool type.
const POOL_LEN: usize = 8 + Pool::INIT_SPACE + Machine::INIT_SPACE;
const MINT_LEN: usize = 82;
const TOKEN_LEN: usize = 165;

/// What the runtime stores for one account.
struct Stored<const N: usize> {
    key: Pubkey,
    owner: Pubkey,
    lamports: u64,
    data: [u8; N],
}

impl<const N: usize> Stored<N> {
    fn new(key: Pubkey, lamports: u64) -> Self {
        Self {
            key,
            owner: crate::ID,
            lamports,
            data: [0; N],
        }
    }

    fn info(&mut self, executable: bool) -> AccountInfo<'_> {
        AccountInfo::new(
            &self.key,
            true,
            true,
            &mut self.lamports,
            &mut self.data,
            &self.owner,
            executable,
        )
    }
}

/// The handlers receive accounts that Anchor has already read and checked against the constraints
/// of their structs. The harnesses build that state, and do not run the constraints.
fn typed<'info, T>(info: &'info AccountInfo<'info>, value: T) -> Box<Account<'info, T>>
where
    T: AccountSerialize + AccountDeserialize + Owner + Clone,
{
    let mut account: Account<'info, T> = Account::try_from_unchecked(info).unwrap();
    account.set_inner(value);
    Box::new(account)
}

fn any_key() -> Pubkey {
    Pubkey::new_from_array(kani::any())
}

/// Any key. The two named keys are cases of their own, because a sample rarely hits them.
fn any_key_or(first: Pubkey, second: Pubkey) -> Pubkey {
    if kani::any() {
        first
    } else if kani::any() {
        second
    } else {
        any_key()
    }
}

fn any_state() -> TicketState {
    match kani::any::<u8>() {
        0 => TicketState::Pending,
        1 => TicketState::Won,
        2 => TicketState::Refunded,
        _ => TicketState::BoughtBack,
    }
}

/// A ticket with every field that decides a payment free.
fn any_ticket(payment_mint: Pubkey) -> Ticket {
    Ticket {
        pool: POOL,
        buyer: any_key(),
        randomness: RECORD,
        deadline_slot: kani::any(),
        payment_mint,
        amount: kani::any(),
        treasury: any_key(),
        claimed: kani::any(),
        state: any_state(),
        ..pending_ticket()
    }
}

fn record(settled: bool) -> EcvrfRecord {
    EcvrfRecord {
        receipt: TICKET,
        deployment: [0; 32],
        public_key: [0; 32],
        root: [0; 32],
        snapshot: [0; 32],
        quote_digest: [0; 32],
        accepted_slot: 0,
        timeout: 0,
        pool_mint: Pubkey::default(),
        pool_price: 0,
        settlement: settled.then(|| EcvrfSettlement {
            proof: [0; 80],
            output: [0; 64],
            commitment: [0; 32],
            prize: Pubkey::default(),
            slot: 0,
            slot_hash: [0; 32],
        }),
    }
}

fn fixed_pool(available: u128) -> Pool {
    Pool {
        admin: Pubkey::default(),
        seeded: SIZE,
        settled: 0,
        root: [0; 32],
        available,
        queue: vec![TICKET],
    }
}

fn weighted_pool() -> Machine {
    let mut machine = machine_with_one_prize(10_000, 1);
    machine.pending = Some(TICKET);
    machine
}

fn is_error(result: &Result<()>, error: InventoryError) -> bool {
    *result == Err(error.into())
}

static SLOT: AtomicU64 = AtomicU64::new(0);
static NOW: AtomicI64 = AtomicI64::new(0);

fn clock() -> std::result::Result<Clock, ProgramError> {
    Ok(Clock {
        slot: SLOT.load(Relaxed),
        unix_timestamp: NOW.load(Relaxed),
        ..Clock::default()
    })
}

// The bytes of a log do not affect any property here.
fn no_payment_log(_: &PaymentClaimed) -> Vec<u8> {
    vec![]
}

fn no_refund_log(_: &DrawRefunded) -> Vec<u8> {
    vec![]
}

fn no_fulfilled_log(_: &DrawFulfilled) -> Vec<u8> {
    vec![]
}

fn no_delivered_log(_: &EcvrfDelivered) -> Vec<u8> {
    vec![]
}

fn no_close_log(_: &EcvrfTicketClosed) -> Vec<u8> {
    vec![]
}

/// The wallet that the ticket fixed at the purchase for its outcome.
fn recorded_recipient(ticket: &Ticket) -> Pubkey {
    match ticket.state {
        TicketState::Refunded => ticket.buyer,
        _ => ticket.treasury,
    }
}

// The token stubs stand for calls that a SOL ticket without token accounts never makes.
#[kani::proof]
#[kani::unwind(33)]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
#[kani::stub(<PaymentClaimed as anchor_lang::Event>::data, no_payment_log)]
#[kani::stub(
    anchor_spl::associated_token::get_associated_token_address_with_program_id,
    token_address
)]
#[kani::stub(anchor_spl::token_interface::transfer_checked, move_tokens)]
#[kani::stub(anchor_spl::token_interface::close_account, close_tokens)]
fn claim_pays_sol_to_the_recorded_recipient() {
    let ticket = any_ticket(NATIVE_MINT);
    let (escrowed, held): (u64, u64) = (kani::any(), kani::any());
    // The lamports of all accounts together fit in a u64.
    kani::assume(escrowed.checked_add(held).is_some());
    let mut stored_ticket = Stored::<TICKET_LEN>::new(TICKET, escrowed);
    let mut stored_pool = Stored::<0>::new(POOL, 1);
    let mut stored_buyer = Stored::<0>::new(ticket.buyer, 1);
    let mut stored_recipient = Stored::<0>::new(any_key_or(ticket.buyer, ticket.treasury), held);
    let ticket_info = stored_ticket.info(false);
    let pool_info = stored_pool.info(false);
    let buyer_info = stored_buyer.info(false);
    let recipient_info = stored_recipient.info(false);
    let mut accounts = ClaimPayment {
        pool: UncheckedAccount::try_from(&pool_info),
        receipt: typed(&ticket_info, ticket.clone()),
        buyer: UncheckedAccount::try_from(&buyer_info),
        recipient: UncheckedAccount::try_from(&recipient_info),
        payment_mint: None,
        escrow_token: None,
        recipient_token: None,
        token_program: None,
    };
    let result = claim(Context {
        program_id: &crate::ID,
        accounts: &mut accounts,
        remaining_accounts: &[],
        bumps: ClaimPaymentBumps::default(),
    });

    let open = ticket.state != TicketState::Pending && !ticket.claimed;
    let to_recorded = *recipient_info.key == recorded_recipient(&ticket);
    let left = u128::from(ticket_info.lamports());
    let received = u128::from(recipient_info.lamports());
    if result.is_ok() {
        kani::assert(to_recorded, "SOL goes only to the recorded recipient");
        kani::assert(open, "only an unpaid finished ticket pays SOL");
        kani::assert(
            left + u128::from(ticket.amount) == u128::from(escrowed)
                && received == u128::from(held) + u128::from(ticket.amount),
            "a SOL claim moves exactly the price",
        );
        kani::assert(accounts.receipt.claimed, "a paid SOL ticket is claimed");
    } else {
        kani::assert(
            left == u128::from(escrowed) && received == u128::from(held),
            "a rejected claim moves no SOL",
        );
        kani::assert(
            !(open && to_recorded && ticket.amount <= escrowed),
            "a SOL claim for the recorded recipient succeeds",
        );
    }
    kani::assert(
        buyer_info.lamports() == 1 && pool_info.lamports() == 1,
        "a SOL claim changes no other balance",
    );
    kani::cover!(
        result.is_ok() && ticket.state == TicketState::Refunded,
        "refund paid in SOL"
    );
    kani::cover!(
        result.is_ok() && ticket.state == TicketState::Won,
        "sale paid in SOL"
    );
    kani::cover!(
        result.is_ok() && ticket.state == TicketState::BoughtBack,
        "sale paid in SOL after a buyback"
    );
    kani::cover!(open && !to_recorded, "wrong recipient");
}

/// Stands for the associated token address. The same three keys give the same address, and another
/// wallet, mint or token program gives another one when the other two keys stay the same.
fn token_address(wallet: &Pubkey, mint: &Pubkey, program: &Pubkey) -> Pubkey {
    let (wallet, mint, program) = (wallet.to_bytes(), mint.to_bytes(), program.to_bytes());
    let mut address = [0; 32];
    for i in 0..32 {
        address[i] = wallet[i] ^ mint[i] ^ program[i];
    }
    Pubkey::new_from_array(address)
}

fn token_program(token_2022: bool) -> Pubkey {
    if token_2022 {
        anchor_spl::token_2022::ID
    } else {
        anchor_spl::token::ID
    }
}

fn token_account(owner: &Pubkey, amount: u64) -> [u8; TOKEN_LEN] {
    let mut data = [0; TOKEN_LEN];
    data[32..64].copy_from_slice(owner.as_ref());
    data[64..72].copy_from_slice(&amount.to_le_bytes());
    // The account is initialized.
    data[108] = 1;
    data
}

fn token_amount(info: &AccountInfo) -> u64 {
    let data = info.try_borrow_data().unwrap();
    u64::from_le_bytes(data[64..72].try_into().unwrap())
}

fn set_token_amount(info: &AccountInfo, amount: u64) {
    info.try_borrow_mut_data().unwrap()[64..72].copy_from_slice(&amount.to_le_bytes());
}

// The next two functions do to the balances what the token program does. It checks the authority,
// the mint and the decimals, and can only reject more calls than these.
fn move_tokens<'info>(
    ctx: CpiContext<'_, '_, '_, 'info, TransferChecked<'info>>,
    amount: u64,
    _: u8,
) -> Result<()> {
    let from = token_amount(&ctx.accounts.from).checked_sub(amount);
    let to = token_amount(&ctx.accounts.to).checked_add(amount);
    let (Some(from), Some(to)) = (from, to) else {
        return err!(InventoryError::InvalidPayment);
    };
    set_token_amount(&ctx.accounts.from, from);
    set_token_amount(&ctx.accounts.to, to);
    Ok(())
}

fn close_tokens<'info>(ctx: CpiContext<'_, '_, '_, 'info, CloseAccount<'info>>) -> Result<()> {
    let account = &ctx.accounts.account;
    require!(token_amount(account) == 0, InventoryError::InvalidPayment);
    let rent = account.lamports();
    account.sub_lamports(rent)?;
    ctx.accounts.destination.add_lamports(rent)?;
    Ok(())
}

/// One claim with token accounts. `given` says which of the mint, the escrow, the account of the
/// recipient and the token program the caller passes. Returns whether the claim paid, and the ticket.
///
/// The harnesses below split every input into cases, and all of them run these same checks. A case
/// fixes values that choose the path through `claim`, so each run has a smaller model. The state is
/// `Refunded` or another one, the called program is SPL Token or Token-2022, and `given` is either
/// all four accounts or has a first one that is missing.
fn check_token_claim(state: TicketState, token_2022: bool, given: [bool; 4]) -> (bool, Ticket) {
    let ticket = Ticket {
        state,
        ..any_ticket(any_key_or(NATIVE_MINT, OTHER))
    };
    let recorded = recorded_recipient(&ticket);
    let program = token_program(token_2022);
    let mint = any_key_or(ticket.payment_mint, OTHER);
    let escrow = token_address(&TICKET, &mint, &program);
    let paid_to = token_address(&recorded, &mint, &program);
    let (escrowed, held): (u64, u64) = (kani::any(), kani::any());
    // The supply of a mint fits in a u64.
    kani::assume(escrowed.checked_add(held).is_some());

    let mut stored_ticket = Stored::<TICKET_LEN>::new(TICKET, 1);
    let mut stored_pool = Stored::<0>::new(POOL, 1);
    let mut stored_buyer = Stored::<0>::new(ticket.buyer, 1);
    let mut stored_recipient = Stored::<0>::new(any_key_or(ticket.buyer, ticket.treasury), 1);
    let mut stored_mint = Stored::<MINT_LEN>::new(mint, 1);
    // Anchor accepts either token program here, also one that is not the called program.
    stored_mint.owner = token_program(kani::any());
    // The mint is initialized.
    stored_mint.data[45] = 1;
    let mut stored_escrow = Stored::<TOKEN_LEN>::new(any_key_or(escrow, paid_to), 2);
    stored_escrow.owner = token_program(kani::any());
    stored_escrow.data = token_account(&TICKET, escrowed);
    let mut stored_to = Stored::<TOKEN_LEN>::new(
        any_key_or(paid_to, token_address(&ticket.buyer, &mint, &program)),
        2,
    );
    stored_to.owner = token_program(kani::any());
    stored_to.data = token_account(&any_key_or(ticket.buyer, ticket.treasury), held);
    let mut stored_program = Stored::<0>::new(program, 1);
    let ticket_info = stored_ticket.info(false);
    let pool_info = stored_pool.info(false);
    let buyer_info = stored_buyer.info(false);
    let recipient_info = stored_recipient.info(false);
    let mint_info = stored_mint.info(false);
    let escrow_info = stored_escrow.info(false);
    let to_info = stored_to.info(false);
    let program_info = stored_program.info(true);

    // `claim_pays_sol_to_the_recorded_recipient` covers a SOL ticket without them.
    kani::assume(ticket.payment_mint != NATIVE_MINT || given.contains(&true));
    let mut accounts = ClaimPayment {
        pool: UncheckedAccount::try_from(&pool_info),
        receipt: typed(&ticket_info, ticket.clone()),
        buyer: UncheckedAccount::try_from(&buyer_info),
        recipient: UncheckedAccount::try_from(&recipient_info),
        payment_mint: given[0]
            .then(|| Box::new(InterfaceAccount::try_from_unchecked(&mint_info).unwrap())),
        escrow_token: given[1]
            .then(|| Box::new(InterfaceAccount::try_from_unchecked(&escrow_info).unwrap())),
        recipient_token: given[2]
            .then(|| Box::new(InterfaceAccount::try_from_unchecked(&to_info).unwrap())),
        token_program: given[3].then(|| Interface::try_from(&program_info).unwrap()),
    };
    let to_owner = accounts
        .recipient_token
        .as_ref()
        .map(|account| account.owner);
    let result = claim(Context {
        program_id: &crate::ID,
        accounts: &mut accounts,
        remaining_accounts: &[],
        bumps: ClaimPaymentBumps::default(),
    });

    if result.is_ok() {
        kani::assert(
            *recipient_info.key == recorded
                && *to_info.key == paid_to
                && to_owner == Some(recorded),
            "tokens go only to the recorded recipient",
        );
        kani::assert(
            *escrow_info.key == escrow,
            "tokens leave only the escrow of the ticket",
        );
        kani::assert(
            ticket.state != TicketState::Pending && !ticket.claimed,
            "only an unpaid finished ticket pays tokens",
        );
        kani::assert(
            ticket.payment_mint != NATIVE_MINT && mint == ticket.payment_mint,
            "tokens are paid only in the mint of the purchase",
        );
        kani::assert(
            escrowed >= ticket.amount
                && token_amount(&escrow_info) == 0
                && u128::from(token_amount(&to_info)) == u128::from(escrowed) + u128::from(held),
            "a token claim moves the whole escrow",
        );
        kani::assert(
            escrow_info.lamports() == 0 && buyer_info.lamports() == 3,
            "the escrow rent returns to the buyer",
        );
        kani::assert(accounts.receipt.claimed, "a paid token ticket is claimed");
    }
    kani::assert(
        ticket_info.lamports() == 1 && recipient_info.lamports() == 1 && to_info.lamports() == 2,
        "a token claim changes no other SOL balance",
    );
    kani::cover!(
        result.is_err() && ticket.payment_mint == NATIVE_MINT,
        "SOL ticket with token accounts"
    );
    (result.is_ok(), ticket)
}

fn check_token_refund(token_2022: bool) {
    let (paid, _) = check_token_claim(TicketState::Refunded, token_2022, [true; 4]);
    kani::cover!(paid, "refund paid in tokens");
}

/// Every state except `Refunded`, so together with `check_token_refund` this is any ticket.
fn check_token_sale(token_2022: bool) {
    let state = if kani::any() {
        TicketState::Pending
    } else if kani::any() {
        TicketState::Won
    } else {
        TicketState::BoughtBack
    };
    let (paid, _) = check_token_claim(state, token_2022, [true; 4]);
    kani::cover!(paid && state == TicketState::Won, "sale paid in tokens");
    kani::cover!(
        paid && state == TicketState::BoughtBack,
        "sale paid in tokens after a buyback"
    );
}

/// Any ticket and either token program, with at least one account left out.
fn check_missing_account(given: [bool; 4]) {
    let (paid, ticket) = check_token_claim(any_state(), kani::any(), given);
    kani::cover!(
        !paid
            && ticket.state != TicketState::Pending
            && !ticket.claimed
            && ticket.payment_mint != NATIVE_MINT,
        "unpaid finished ticket without a token account"
    );
}

/// Anchor writes the owner of a token account into the message for a wrong owner. The base58 digits
/// of that text are costly to model, and no property reads them.
fn no_key_text(_: &Pubkey, _: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    Ok(())
}

#[kani::proof]
#[kani::unwind(33)]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
#[kani::stub(<PaymentClaimed as anchor_lang::Event>::data, no_payment_log)]
#[kani::stub(
    anchor_spl::associated_token::get_associated_token_address_with_program_id,
    token_address
)]
#[kani::stub(anchor_spl::token_interface::transfer_checked, move_tokens)]
#[kani::stub(anchor_spl::token_interface::close_account, close_tokens)]
#[kani::stub(<Pubkey as std::fmt::Display>::fmt, no_key_text)]
fn claim_pays_an_spl_refund_to_the_buyer() {
    check_token_refund(false);
}

#[kani::proof]
#[kani::unwind(33)]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
#[kani::stub(<PaymentClaimed as anchor_lang::Event>::data, no_payment_log)]
#[kani::stub(
    anchor_spl::associated_token::get_associated_token_address_with_program_id,
    token_address
)]
#[kani::stub(anchor_spl::token_interface::transfer_checked, move_tokens)]
#[kani::stub(anchor_spl::token_interface::close_account, close_tokens)]
#[kani::stub(<Pubkey as std::fmt::Display>::fmt, no_key_text)]
fn claim_pays_a_token_2022_refund_to_the_buyer() {
    check_token_refund(true);
}

#[kani::proof]
#[kani::unwind(33)]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
#[kani::stub(<PaymentClaimed as anchor_lang::Event>::data, no_payment_log)]
#[kani::stub(
    anchor_spl::associated_token::get_associated_token_address_with_program_id,
    token_address
)]
#[kani::stub(anchor_spl::token_interface::transfer_checked, move_tokens)]
#[kani::stub(anchor_spl::token_interface::close_account, close_tokens)]
#[kani::stub(<Pubkey as std::fmt::Display>::fmt, no_key_text)]
fn claim_pays_an_spl_sale_to_the_proceeds_wallet() {
    check_token_sale(false);
}

#[kani::proof]
#[kani::unwind(33)]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
#[kani::stub(<PaymentClaimed as anchor_lang::Event>::data, no_payment_log)]
#[kani::stub(
    anchor_spl::associated_token::get_associated_token_address_with_program_id,
    token_address
)]
#[kani::stub(anchor_spl::token_interface::transfer_checked, move_tokens)]
#[kani::stub(anchor_spl::token_interface::close_account, close_tokens)]
#[kani::stub(<Pubkey as std::fmt::Display>::fmt, no_key_text)]
fn claim_pays_a_token_2022_sale_to_the_proceeds_wallet() {
    check_token_sale(true);
}

// The first missing account is a constant in each call, so Kani can leave out the transfer.
#[kani::proof]
#[kani::unwind(33)]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
#[kani::stub(<PaymentClaimed as anchor_lang::Event>::data, no_payment_log)]
#[kani::stub(
    anchor_spl::associated_token::get_associated_token_address_with_program_id,
    token_address
)]
#[kani::stub(anchor_spl::token_interface::transfer_checked, move_tokens)]
#[kani::stub(anchor_spl::token_interface::close_account, close_tokens)]
#[kani::stub(<Pubkey as std::fmt::Display>::fmt, no_key_text)]
fn claim_rejects_a_missing_mint_or_escrow() {
    if kani::any() {
        check_missing_account([false, kani::any(), kani::any(), kani::any()]);
    } else {
        check_missing_account([true, false, kani::any(), kani::any()]);
    }
}

#[kani::proof]
#[kani::unwind(33)]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
#[kani::stub(<PaymentClaimed as anchor_lang::Event>::data, no_payment_log)]
#[kani::stub(
    anchor_spl::associated_token::get_associated_token_address_with_program_id,
    token_address
)]
#[kani::stub(anchor_spl::token_interface::transfer_checked, move_tokens)]
#[kani::stub(anchor_spl::token_interface::close_account, close_tokens)]
#[kani::stub(<Pubkey as std::fmt::Display>::fmt, no_key_text)]
fn claim_rejects_a_missing_recipient_account_or_program() {
    if kani::any() {
        check_missing_account([true, true, false, kani::any()]);
    } else {
        check_missing_account([true, true, true, false]);
    }
}

#[kani::proof]
#[kani::unwind(33)]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
#[kani::stub(<PaymentClaimed as anchor_lang::Event>::data, no_payment_log)]
#[kani::stub(
    anchor_spl::associated_token::get_associated_token_address_with_program_id,
    token_address
)]
#[kani::stub(anchor_spl::token_interface::transfer_checked, move_tokens)]
#[kani::stub(anchor_spl::token_interface::close_account, close_tokens)]
fn claim_rejects_a_repeat() {
    let ticket = any_ticket(NATIVE_MINT);
    let recorded = recorded_recipient(&ticket);
    let refunded = ticket.state == TicketState::Refunded;
    let (escrowed, held): (u64, u64) = (kani::any(), kani::any());
    kani::assume(escrowed.checked_add(held).is_some());
    let mut stored_ticket = Stored::<TICKET_LEN>::new(TICKET, escrowed);
    let mut stored_pool = Stored::<0>::new(POOL, 1);
    let mut stored_buyer = Stored::<0>::new(ticket.buyer, 1);
    let mut stored_recipient = Stored::<0>::new(recorded, held);
    let mut stored_next = Stored::<0>::new(any_key_or(ticket.buyer, ticket.treasury), 0);
    let ticket_info = stored_ticket.info(false);
    let pool_info = stored_pool.info(false);
    let buyer_info = stored_buyer.info(false);
    let recipient_info = stored_recipient.info(false);
    let next_info = stored_next.info(false);
    let mut accounts = ClaimPayment {
        pool: UncheckedAccount::try_from(&pool_info),
        receipt: typed(&ticket_info, ticket),
        buyer: UncheckedAccount::try_from(&buyer_info),
        recipient: UncheckedAccount::try_from(&recipient_info),
        payment_mint: None,
        escrow_token: None,
        recipient_token: None,
        token_program: None,
    };
    let first = claim(Context {
        program_id: &crate::ID,
        accounts: &mut accounts,
        remaining_accounts: &[],
        bumps: ClaimPaymentBumps::default(),
    });
    kani::assume(first.is_ok());
    let left = ticket_info.lamports();
    accounts.recipient = UncheckedAccount::try_from(&next_info);
    let second = claim(Context {
        program_id: &crate::ID,
        accounts: &mut accounts,
        remaining_accounts: &[],
        bumps: ClaimPaymentBumps::default(),
    });
    kani::assert(
        is_error(&second, InventoryError::InvalidState),
        "a paid ticket cannot be claimed again",
    );
    kani::assert(
        ticket_info.lamports() == left && next_info.lamports() == 0,
        "a repeated claim moves no SOL",
    );
    kani::cover!(refunded, "repeat after a refund");
    kani::cover!(!refunded, "repeat after a sale");
}

fn no_slot_hash(_: u64) -> Result<[u8; 32]> {
    err!(InventoryError::EntropyUnavailable)
}

// `settle` reads the slot hash right after its check of the state and the time. Without a hash it
// stops there with an error of its own, so the error says which of the two checks failed. The other
// stubs of `settle` are for code after that point. They keep the curve and hash code out of the model.
#[kani::proof]
#[kani::unwind(33)]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
#[kani::stub(<Clock as SolanaSysvar>::get, clock)]
#[kani::stub(<DrawRefunded as anchor_lang::Event>::data, no_refund_log)]
#[kani::stub(crate::ecvrf::read_slot_hash, no_slot_hash)]
#[kani::stub(crate::ecvrf::valid_point, point_is_valid)]
#[kani::stub(solana_sha256_hasher::hashv, zero_hash)]
#[kani::stub(solana_ecvrf::Proof::verify, proof_is_valid)]
#[kani::stub(Pubkey::find_program_address, derived_key)]
#[kani::stub(CoreAsset::transfer, asset_moves)]
fn the_deadline_separates_settlement_and_refund() {
    let ticket = any_ticket(any_key());
    let slot: u64 = kani::any();
    let settled: bool = kani::any();
    let weighted: bool = kani::any();
    SLOT.store(slot, Relaxed);
    let mut stored_ticket = Stored::<TICKET_LEN>::new(TICKET, 1);
    let mut stored_record = Stored::<RECORD_LEN>::new(RECORD, 1);
    let mut stored_pool = Stored::<POOL_LEN>::new(POOL, 1);
    let mut stored_other = Stored::<0>::new(OTHER, 1);
    let mut stored_system = Stored::<0>::new(System::id(), 1);
    let ticket_info = stored_ticket.info(false);
    let record_info = stored_record.info(false);
    let pool_info = stored_pool.info(false);
    let other_info = stored_other.info(false);
    let system_info = stored_system.info(true);
    let (inventory, machine) = if weighted {
        (None, Some(typed(&pool_info, weighted_pool())))
    } else {
        (Some(typed(&pool_info, fixed_pool(FULL))), None)
    };
    let mut accounts = SettleEcvrf {
        payer: Signer::try_from(&other_info).unwrap(),
        receipt: typed(&ticket_info, ticket.clone()),
        record: typed(&record_info, record(settled)),
        buyer: UncheckedAccount::try_from(&other_info),
        inventory,
        machine,
        prize: None,
        rent_payer: None,
        core: CoreAsset {
            asset: UncheckedAccount::try_from(&other_info),
            core_program: UncheckedAccount::try_from(&other_info),
            collection: None,
        },
        system_program: Program::try_from(&system_info).unwrap(),
    };
    let settlement = settle(
        Context {
            program_id: &crate::ID,
            accounts: &mut accounts,
            remaining_accounts: &[],
            bumps: SettleEcvrfBumps::default(),
        },
        [0; 80],
    );
    let mut accounts = RefundEcvrf {
        receipt: accounts.receipt,
        record: accounts.record,
        inventory: accounts.inventory,
        machine: accounts.machine,
    };
    let refunded = refund(Context {
        program_id: &crate::ID,
        accounts: &mut accounts,
        remaining_accounts: &[],
        bumps: RefundEcvrfBumps::default(),
    });

    let open = ticket.state == TicketState::Pending && !settled;
    let can_settle = is_error(&settlement, InventoryError::EntropyUnavailable);
    kani::assert(
        !(can_settle && refunded.is_ok()),
        "no slot allows both a settlement and a refund",
    );
    kani::assert(
        can_settle == (open && slot < ticket.deadline_slot),
        "a settlement is open exactly before the deadline",
    );
    kani::assert(
        refunded.is_ok() == (open && slot >= ticket.deadline_slot),
        "a refund is open exactly from the deadline",
    );
    kani::assert(
        can_settle || is_error(&settlement, InventoryError::InvalidState),
        "a closed settlement returns InvalidState",
    );
    kani::assert(
        refunded.is_ok() || is_error(&refunded, InventoryError::InvalidState),
        "a closed refund returns InvalidState",
    );
    let after = &accounts.receipt;
    kani::assert(
        after.state
            == if refunded.is_ok() {
                TicketState::Refunded
            } else {
                ticket.state
            },
        "only a refund marks the ticket refunded",
    );
    kani::assert(
        after.buyer == ticket.buyer
            && after.treasury == ticket.treasury
            && after.amount == ticket.amount
            && after.payment_mint == ticket.payment_mint
            && after.claimed == ticket.claimed,
        "a refund keeps the terms of the payment",
    );
    kani::cover!(
        can_settle && u128::from(slot) + 1 == u128::from(ticket.deadline_slot),
        "last slot of the settlement"
    );
    kani::cover!(
        refunded.is_ok() && slot == ticket.deadline_slot && weighted,
        "first slot of a weighted refund"
    );
    kani::cover!(
        refunded.is_ok() && slot == ticket.deadline_slot && !weighted,
        "first slot of a fixed refund"
    );
    kani::cover!(open && ticket.deadline_slot == 0, "deadline at slot zero");
}

fn check_one_refund(weighted: bool) {
    SLOT.store(kani::any(), Relaxed);
    let mut stored_ticket = Stored::<TICKET_LEN>::new(TICKET, 1);
    let mut stored_record = Stored::<RECORD_LEN>::new(RECORD, 1);
    let mut stored_pool = Stored::<POOL_LEN>::new(POOL, 1);
    let ticket_info = stored_ticket.info(false);
    let record_info = stored_record.info(false);
    let pool_info = stored_pool.info(false);
    let (inventory, machine) = if weighted {
        (None, Some(typed(&pool_info, weighted_pool())))
    } else {
        (Some(typed(&pool_info, fixed_pool(FULL))), None)
    };
    let mut accounts = RefundEcvrf {
        receipt: typed(&ticket_info, any_ticket(any_key())),
        record: typed(&record_info, record(kani::any())),
        inventory,
        machine,
    };
    let first = refund(Context {
        program_id: &crate::ID,
        accounts: &mut accounts,
        remaining_accounts: &[],
        bumps: RefundEcvrfBumps::default(),
    });
    kani::assume(first.is_ok());
    // Put the ticket back in the pool, so only the ticket itself can reject the second call. A new
    // list has a length that Kani knows, which keeps the check small.
    if let Some(pool) = &mut accounts.inventory {
        pool.queue = vec![TICKET];
    }
    if let Some(pool) = &mut accounts.machine {
        pool.pending = Some(TICKET);
    }
    SLOT.store(kani::any(), Relaxed);
    let second = refund(Context {
        program_id: &crate::ID,
        accounts: &mut accounts,
        remaining_accounts: &[],
        bumps: RefundEcvrfBumps::default(),
    });
    kani::assert(
        is_error(&second, InventoryError::InvalidState),
        "a refunded ticket cannot be refunded again",
    );
    kani::cover!(first.is_ok(), "repeat after a refund");
}

#[kani::proof]
#[kani::unwind(33)]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
#[kani::stub(<Clock as SolanaSysvar>::get, clock)]
#[kani::stub(<DrawRefunded as anchor_lang::Event>::data, no_refund_log)]
fn a_fixed_refund_rejects_a_repeat() {
    check_one_refund(false);
}

#[kani::proof]
#[kani::unwind(33)]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
#[kani::stub(<Clock as SolanaSysvar>::get, clock)]
#[kani::stub(<DrawRefunded as anchor_lang::Event>::data, no_refund_log)]
fn a_weighted_refund_rejects_a_repeat() {
    check_one_refund(true);
}

// The functions below let a settlement run to its end. Each returns a success of the real function.
fn zero_hash(_: &[&[u8]]) -> Hash {
    Hash::new_from_array([0; 32])
}

fn some_slot_hash(_: u64) -> Result<[u8; 32]> {
    Ok([0; 32])
}

fn point_is_valid(_: [u8; 32]) -> bool {
    true
}

fn proof_is_valid(
    _: &Proof,
    _: &PublicKey,
    _: &[u8],
) -> std::result::Result<Output, solana_ecvrf::Error> {
    Ok([0; 64])
}

fn derived_key(_: &[&[u8]], _: &Pubkey) -> (Pubkey, u8) {
    (DERIVED, 0)
}

fn only_prize(_: &[u8], _: &[u32; TIERS], _: &[u128; TIERS]) -> Result<(u8, u8)> {
    Ok((0, 0))
}

// Kani compares the number of lifetimes that a method and its replacement fix early. The bound puts
// `'info` in that group here, as the `impl` block does for the method.
fn asset_moves<'info: 'info>(
    _: &CoreAsset<'info>,
    _: &AccountInfo<'info>,
    _: &AccountInfo<'info>,
    _: &AccountInfo<'info>,
    _: &AccountInfo<'info>,
    _: &[&[&[u8]]],
) -> Result<()> {
    Ok(())
}

fn check_settled(result: &Result<()>, before: &Ticket, after: &Ticket, record: &EcvrfRecord) {
    if result.is_ok() {
        kani::assert(after.state == TicketState::Won, "a settled ticket is won");
        kani::assert(
            record.settlement.is_some(),
            "a settlement is written to the record",
        );
        kani::assert(
            after.buyer == before.buyer
                && after.treasury == before.treasury
                && after.amount == before.amount
                && after.payment_mint == before.payment_mint
                && after.claimed == before.claimed,
            "a settlement keeps the terms of the payment",
        );
    }
}

/// The refund of a ticket that `settle` has just finished, at any slot. The ticket is back in the
/// pool, so only the ticket and its record can reject the refund.
fn check_no_refund(mut accounts: SettleEcvrf) {
    SLOT.store(kani::any(), Relaxed);
    // The settlement leaves the ticket in the queue and moves the head past it. As above, the
    // list is a new one.
    if let Some(pool) = &mut accounts.inventory {
        kani::assert(
            pool.settled == 1,
            "a settlement moves the head of the queue by one",
        );
        // The same value as a constant, so that Kani also knows the position of the ticket.
        pool.settled = 1;
        pool.queue = vec![TICKET, TICKET];
    }
    if let Some(pool) = &mut accounts.machine {
        pool.pending = Some(TICKET);
    }
    let mut accounts = RefundEcvrf {
        receipt: accounts.receipt,
        record: accounts.record,
        inventory: accounts.inventory,
        machine: accounts.machine,
    };
    let refunded = refund(Context {
        program_id: &crate::ID,
        accounts: &mut accounts,
        remaining_accounts: &[],
        bumps: RefundEcvrfBumps::default(),
    });
    kani::assert(
        is_error(&refunded, InventoryError::InvalidState),
        "a settled ticket cannot be refunded",
    );
}

// Every attribute of a harness adds to the depth of the macro expansion, and 15 of them pass the
// limit of the compiler. A set counts as one.
kani::stub_set!(
    no_error_strings,
    stub(crate::InventoryError::name, no_error_name),
    stub(
        <crate::InventoryError as std::fmt::Display>::fmt,
        no_error_text
    ),
);

#[kani::proof]
#[kani::unwind(33)]
#[kani::use_stub_set(no_error_strings)]
#[kani::stub(<Clock as SolanaSysvar>::get, clock)]
#[kani::stub(<DrawRefunded as anchor_lang::Event>::data, no_refund_log)]
#[kani::stub(<EcvrfDelivered as anchor_lang::Event>::data, no_delivered_log)]
#[kani::stub(crate::ecvrf::read_slot_hash, some_slot_hash)]
#[kani::stub(crate::ecvrf::valid_point, point_is_valid)]
#[kani::stub(solana_sha256_hasher::hashv, zero_hash)]
#[kani::stub(solana_ecvrf::Proof::verify, proof_is_valid)]
#[kani::stub(Pubkey::find_program_address, derived_key)]
#[kani::stub(crate::selection::fixed_serial, any_serial_in_stock)]
#[kani::stub(CoreAsset::transfer, asset_moves)]
fn a_fixed_settlement_ends_the_purchase() {
    let mut ticket = any_ticket(any_key());
    let available: u128 = kani::any();
    ticket.available_before[0] = available;
    SLOT.store(kani::any(), Relaxed);
    let mut stored_ticket = Stored::<TICKET_LEN>::new(TICKET, 1);
    let mut stored_record = Stored::<RECORD_LEN>::new(RECORD, 1);
    let mut stored_pool = Stored::<POOL_LEN>::new(POOL, 1);
    let mut stored_asset = Stored::<0>::new(DERIVED, 1);
    let mut stored_other = Stored::<0>::new(OTHER, 1);
    let mut stored_system = Stored::<0>::new(System::id(), 1);
    let ticket_info = stored_ticket.info(false);
    let record_info = stored_record.info(false);
    let pool_info = stored_pool.info(false);
    let asset_info = stored_asset.info(false);
    let other_info = stored_other.info(false);
    let system_info = stored_system.info(true);
    let mut accounts = SettleEcvrf {
        payer: Signer::try_from(&other_info).unwrap(),
        receipt: typed(&ticket_info, ticket.clone()),
        record: typed(&record_info, record(false)),
        buyer: UncheckedAccount::try_from(&other_info),
        inventory: Some(typed(&pool_info, fixed_pool(available))),
        machine: None,
        prize: None,
        rent_payer: None,
        core: CoreAsset {
            asset: UncheckedAccount::try_from(&asset_info),
            core_program: UncheckedAccount::try_from(&other_info),
            collection: Some(UncheckedAccount::try_from(&asset_info)),
        },
        system_program: Program::try_from(&system_info).unwrap(),
    };
    let result = settle(
        Context {
            program_id: &crate::ID,
            accounts: &mut accounts,
            remaining_accounts: &[],
            bumps: SettleEcvrfBumps {
                inventory: Some(0),
                ..SettleEcvrfBumps::default()
            },
        },
        [0; 80],
    );
    check_settled(&result, &ticket, &accounts.receipt, &accounts.record);
    kani::cover!(result.is_ok(), "fixed settlement");
    if result.is_ok() {
        check_no_refund(accounts);
    }
}

#[kani::proof]
// The comparison of the four stock masks reads 64 bytes.
#[kani::unwind(65)]
#[kani::use_stub_set(no_error_strings)]
#[kani::stub(<Clock as SolanaSysvar>::get, clock)]
#[kani::stub(<DrawRefunded as anchor_lang::Event>::data, no_refund_log)]
#[kani::stub(<DrawFulfilled as anchor_lang::Event>::data, no_fulfilled_log)]
#[kani::stub(<EcvrfDelivered as anchor_lang::Event>::data, no_delivered_log)]
#[kani::stub(crate::ecvrf::read_slot_hash, some_slot_hash)]
#[kani::stub(crate::ecvrf::valid_point, point_is_valid)]
#[kani::stub(solana_sha256_hasher::hashv, zero_hash)]
#[kani::stub(solana_ecvrf::Proof::verify, proof_is_valid)]
#[kani::stub(Pubkey::find_program_address, derived_key)]
#[kani::stub(crate::selection::weighted_position, only_prize)]
#[kani::stub(CoreAsset::transfer, asset_moves)]
fn a_weighted_settlement_ends_the_purchase() {
    let machine = weighted_pool();
    let ticket = Ticket {
        available_before: machine.available,
        weights: machine.policy.weights,
        ..any_ticket(any_key())
    };
    SLOT.store(kani::any(), Relaxed);
    let mut stored_ticket = Stored::<TICKET_LEN>::new(TICKET, 1);
    let mut stored_record = Stored::<RECORD_LEN>::new(RECORD, 1);
    let mut stored_pool = Stored::<POOL_LEN>::new(POOL, 1);
    let mut stored_prize = Stored::<PRIZE_LEN>::new(DERIVED, 1);
    let mut stored_other = Stored::<0>::new(OTHER, 1);
    let mut stored_system = Stored::<0>::new(System::id(), 1);
    let ticket_info = stored_ticket.info(false);
    let record_info = stored_record.info(false);
    let pool_info = stored_pool.info(false);
    let prize_info = stored_prize.info(false);
    let other_info = stored_other.info(false);
    let system_info = stored_system.info(true);
    let prize = typed(
        &prize_info,
        Prize {
            pool: POOL,
            asset: OTHER,
            tier: 0,
            position: 0,
            declared_value: 1,
            rent_payer: OTHER,
        },
    );
    // Closing an account shrinks its data in the memory layout of the runtime, which is not here.
    // Data that is already empty needs no change.
    *prize_info.try_borrow_mut_data().unwrap() = &mut [];
    let mut accounts = SettleEcvrf {
        payer: Signer::try_from(&other_info).unwrap(),
        receipt: typed(&ticket_info, ticket.clone()),
        record: typed(&record_info, record(false)),
        buyer: UncheckedAccount::try_from(&other_info),
        inventory: None,
        machine: Some(typed(&pool_info, machine)),
        prize: Some(*prize),
        rent_payer: Some(UncheckedAccount::try_from(&other_info)),
        core: CoreAsset {
            asset: UncheckedAccount::try_from(&other_info),
            core_program: UncheckedAccount::try_from(&other_info),
            collection: None,
        },
        system_program: Program::try_from(&system_info).unwrap(),
    };
    let result = settle(
        Context {
            program_id: &crate::ID,
            accounts: &mut accounts,
            remaining_accounts: &[],
            bumps: SettleEcvrfBumps::default(),
        },
        [0; 80],
    );
    check_settled(&result, &ticket, &accounts.receipt, &accounts.record);
    kani::cover!(result.is_ok(), "weighted settlement");
    if result.is_ok() {
        check_no_refund(accounts);
    }
}

fn accept_call(_: &Instruction, _: &[AccountInfo], _: &[&[&[u8]]]) -> ProgramResult {
    Ok(())
}

const GRACE: u128 = 256;
const CENTURY: i128 = 3_153_600_000;
const HOUR: i128 = 3_600;

#[kani::proof]
#[kani::unwind(33)]
#[kani::stub(crate::InventoryError::name, no_error_name)]
#[kani::stub(<crate::InventoryError as std::fmt::Display>::fmt, no_error_text)]
#[kani::stub(<Clock as SolanaSysvar>::get, clock)]
#[kani::stub(<EcvrfTicketClosed as anchor_lang::Event>::data, no_close_log)]
#[kani::stub(anchor_lang::solana_program::program::invoke_signed, accept_call)]
fn a_record_closes_only_when_every_condition_holds() {
    let expiry: [u8; 8] = kani::any();
    let mut ticket = Ticket {
        buyback_amount: kani::any(),
        buyback_until: kani::any(),
        ..any_ticket(any_key())
    };
    ticket.request_id[..8].copy_from_slice(&expiry);
    let settled: bool = kani::any();
    let (slot, now): (u64, i64) = (kani::any(), kani::any());
    SLOT.store(slot, Relaxed);
    NOW.store(now, Relaxed);
    let mut stored_ticket = Stored::<TICKET_LEN>::new(TICKET, 1);
    let mut stored_record = Stored::<RECORD_LEN>::new(RECORD, 1);
    let mut stored_buyer = Stored::<0>::new(ticket.buyer, 1);
    let mut stored_program = Stored::<0>::new(crate::ID, 1);
    let ticket_info = stored_ticket.info(false);
    let record_info = stored_record.info(false);
    let buyer_info = stored_buyer.info(false);
    let program_info = stored_program.info(true);
    let mut accounts = CloseEcvrfTicket {
        receipt: typed(&ticket_info, ticket.clone()),
        record: typed(&record_info, record(settled)),
        buyer: UncheckedAccount::try_from(&buyer_info),
        event_authority: UncheckedAccount::try_from(&buyer_info),
        program: UncheckedAccount::try_from(&program_info),
    };
    let result = close(Context {
        program_id: &crate::ID,
        accounts: &mut accounts,
        remaining_accounts: &[],
        bumps: CloseEcvrfTicketBumps::default(),
    });

    let matches_record = match ticket.state {
        TicketState::Pending => false,
        TicketState::Refunded => !settled,
        TicketState::Won | TicketState::BoughtBack => settled,
    };
    let grace_over = u128::from(slot) > u128::from(ticket.deadline_slot) + GRACE;
    let offer_over = ticket.state != TicketState::Won
        || ticket.buyback_amount == 0
        || slot > ticket.buyback_until;
    let (time, expires) = (i128::from(now), i128::from(i64::from_le_bytes(expiry)));
    let id_unusable = time > expires || expires > time + CENTURY;
    if result.is_ok() {
        kani::assert(ticket.claimed, "a closed ticket was paid out");
        kani::assert(matches_record, "a closed ticket matches its record");
        kani::assert(grace_over, "a closed ticket is past the grace period");
        kani::assert(offer_over, "a closed ticket has no open buyback offer");
        // `validate_request_expiry` admits an ID from an hour before its expiry through the expiry.
        let later = i128::from(kani::any::<i64>());
        let admitted = later <= expires && expires <= later + HOUR;
        kani::assert(
            later < time || later > time + CENTURY - HOUR || !admitted,
            "the ID of a closed ticket stays unusable for about a century",
        );
    } else {
        kani::assert(
            !(ticket.claimed && matches_record && grace_over && offer_over && id_unusable),
            "a ticket with every condition closes",
        );
    }
    kani::cover!(
        result.is_ok() && ticket.state == TicketState::Refunded,
        "refunded ticket closes"
    );
    kani::cover!(
        result.is_ok() && ticket.state == TicketState::BoughtBack,
        "bought back ticket closes"
    );
    kani::cover!(
        result.is_ok()
            && ticket.state == TicketState::Won
            && ticket.buyback_amount > 0
            && u128::from(slot) == u128::from(ticket.buyback_until) + 1,
        "first slot after the buyback offer"
    );
    kani::cover!(
        result.is_ok() && u128::from(slot) == u128::from(ticket.deadline_slot) + GRACE + 1,
        "first slot after the grace period"
    );
    kani::cover!(
        result.is_ok() && time == expires + 1,
        "first second after the expiry"
    );
    kani::cover!(
        result.is_ok() && expires == time + CENTURY + 1,
        "ID from before the update"
    );
}
