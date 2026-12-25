use anchor_lang::solana_program::bpf_loader_upgradeable::{
    get_program_data_address, UpgradeableLoaderState,
};
use anchor_lang::{
    prelude::Pubkey, solana_program::program_pack::Pack, AccountDeserialize, AccountSerialize,
    InstructionData, Space, ToAccountMetas,
};
use litesvm::{
    types::{FailedTransactionMetadata, TransactionMetadata},
    LiteSVM,
};
use solana_ecvrf::SecretKey;
use solana_instruction::{error::InstructionError, AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_sdk_ids::{system_program, sysvar};
use solana_sha256_hasher::hashv;
use solana_signer::Signer;
use solana_transaction::Transaction;
use solana_transaction_error::TransactionError;
use std::path::Path;

type TransactionResult = Result<TransactionMetadata, Box<FailedTransactionMetadata>>;

fn fixture() -> (LiteSVM, Keypair, Keypair) {
    let authority = Keypair::new();
    let buyer = Keypair::new();
    let mut svm = LiteSVM::new().with_sigverify(true);
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    svm.add_program_from_file(mpl_core::ID, root.join(".demo/nft/core-release.so"))
        .unwrap();
    for (id, name) in [
        (payments::ID, "payments"),
        (gacha::ID, "gacha"),
        (marketplace::ID, "marketplace"),
    ] {
        svm.add_program_from_file(id, root.join(format!("target/deploy/{name}.so")))
            .unwrap();
        // LiteSVM loads immutable programs. Set only the loader's genesis authority,
        // matching the local validator's --upgradeable-program flag.
        let address = get_program_data_address(&id);
        let mut account = svm.get_account(&address).unwrap();
        let metadata = &mut account.data[..UpgradeableLoaderState::size_of_programdata_metadata()];
        bincode::serialize_into(
            metadata,
            &UpgradeableLoaderState::ProgramData {
                slot: 0,
                upgrade_authority_address: Some(authority.pubkey()),
            },
        )
        .unwrap();
        svm.set_account(address, account).unwrap();
    }
    for wallet in [&authority, &buyer] {
        svm.airdrop(&wallet.pubkey(), 2_000_000_000).unwrap();
    }
    (svm, authority, buyer)
}

fn ix(
    program_id: Pubkey,
    accounts: impl ToAccountMetas,
    data: impl InstructionData,
) -> Instruction {
    Instruction {
        program_id,
        accounts: accounts.to_account_metas(None),
        data: data.data(),
    }
}

fn submit(svm: &mut LiteSVM, signer: &Keypair, ix: Instruction) -> TransactionResult {
    submit_all(svm, &[signer], &[ix])
}

/// The first signer pays.
fn submit_all(svm: &mut LiteSVM, signers: &[&Keypair], ixs: &[Instruction]) -> TransactionResult {
    let message = Message::new(ixs, Some(&signers[0].pubkey()));
    svm.send_transaction(Transaction::new(signers, message, svm.latest_blockhash()))
        .map_err(Box::new)
}

fn digest(parts: &[&[u8]]) -> [u8; 32] {
    hashv(parts).to_bytes()
}

/// Replaces the SlotHashes sysvar with `rows`, newest first.
fn set_slot_hashes(svm: &mut LiteSVM, rows: &[(u64, [u8; 32])]) {
    let mut account = svm.get_account(&sysvar::slot_hashes::ID).unwrap();
    account.data = (rows.len() as u64).to_le_bytes().to_vec();
    for (slot, hash) in rows {
        account.data.extend(slot.to_le_bytes());
        account.data.extend(hash);
    }
    account.data.resize(20_488, 0);
    svm.set_account(sysvar::slot_hashes::ID, account).unwrap();
}

/// A distinct stand-in for the bank hash of `slot`.
fn bank_hash(slot: u64) -> [u8; 32] {
    digest(&[b"bank hash", &slot.to_le_bytes()])
}

fn ledger(slots: impl IntoIterator<Item = u64>) -> Vec<(u64, [u8; 32])> {
    slots
        .into_iter()
        .map(|slot| (slot, bank_hash(slot)))
        .collect()
}

fn pda(program: Pubkey, seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &program).0
}

fn rejected(result: TransactionResult, code: u32) {
    rejected_at(result, 0, code);
}

fn rejected_at(result: TransactionResult, index: u8, code: u32) {
    let failure = result.unwrap_err();
    assert_eq!(
        failure.err,
        TransactionError::InstructionError(index, InstructionError::Custom(code)),
        "{}",
        failure.meta.pretty_logs()
    );
}

fn initialize_paid(admin: Pubkey, beneficiary: Pubkey) -> Instruction {
    ix(
        payments::ID,
        payments::accounts::InitializePaid {
            admin,
            config: pda(payments::ID, &[b"paid-config"]),
            program: payments::ID,
            program_data: get_program_data_address(&payments::ID),
            system_program: system_program::ID,
        },
        payments::instruction::InitializePaid {
            quote_signer: beneficiary,
            treasury: beneficiary,
        },
    )
}

#[test]
fn payments_only_authority_initializes_and_admin_rotates_config() {
    let (mut svm, authority, buyer) = fixture();
    let config = pda(payments::ID, &[b"paid-config"]);
    let initialize = |admin| initialize_paid(admin, authority.pubkey());
    let unauthorized = u32::from(payments::DrawError::Unauthorized);
    rejected(
        submit(&mut svm, &buyer, initialize(buyer.pubkey())),
        unauthorized,
    );
    assert!(svm.get_account(&config).is_none());
    submit(&mut svm, &authority, initialize(authority.pubkey())).unwrap();
    let before = svm.get_account(&config).unwrap();
    assert_eq!(before.owner, payments::ID);
    let update = |admin| {
        ix(
            payments::ID,
            payments::accounts::UpdatePaidConfig { admin, config },
            payments::instruction::UpdatePaidConfig {
                quote_signer: buyer.pubkey(),
                treasury: buyer.pubkey(),
            },
        )
    };
    rejected(
        submit(&mut svm, &buyer, update(buyer.pubkey())),
        unauthorized,
    );
    assert_eq!(svm.get_account(&config).unwrap(), before);
    submit(&mut svm, &authority, update(authority.pubkey())).unwrap();
    let after = svm.get_account(&config).unwrap();
    let paid = payments::PaidConfig::try_deserialize(&mut after.data.as_slice()).unwrap();
    assert_eq!(
        (paid.admin, paid.quote_signer, paid.treasury),
        (authority.pubkey(), buyer.pubkey(), buyer.pubkey())
    );
}

fn initialize_inventory(svm: &mut LiteSVM, authority: &Keypair) -> (Pubkey, Pubkey) {
    let pool = pda(gacha::ID, &[b"pool"]);
    let collection = pda(gacha::ID, &[b"collection"]);
    let initialize = ix(
        gacha::ID,
        gacha::accounts::Initialize {
            admin: authority.pubkey(),
            pool,
            collection,
            program: gacha::ID,
            program_data: get_program_data_address(&gacha::ID),
            core_program: mpl_core::ID,
            system_program: system_program::ID,
        },
        gacha::instruction::Initialize {},
    );
    submit(svm, authority, initialize).unwrap();
    (pool, collection)
}

fn hex<const N: usize>(value: &serde_json::Value) -> [u8; N] {
    let text = value.as_str().unwrap();
    assert_eq!(text.len(), N * 2);
    std::array::from_fn(|index| u8::from_str_radix(&text[2 * index..2 * index + 2], 16).unwrap())
}

fn store<T: AccountSerialize + Space>(
    svm: &mut LiteSVM,
    address: Pubkey,
    state: &T,
    principal: u64,
) {
    let mut account = svm.get_account(&address).unwrap_or_default();
    account.data.resize(8 + T::INIT_SPACE, 0);
    state
        .try_serialize(&mut account.data.as_mut_slice())
        .unwrap();
    account.owner = gacha::ID;
    account.lamports = svm.minimum_balance_for_rent_exemption(account.data.len()) + principal;
    svm.set_account(address, account).unwrap();
}

/// The recorded fixed purchase and proof in the ECVRF contract fixture.
fn fixed_vector() -> serde_json::Value {
    let vectors: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../fixtures/ecvrf-contract.json")).unwrap();
    vectors
        .into_iter()
        .find(|vector| vector["kind"] == "inventory")
        .unwrap()
}

#[test]
fn fixed_ecvrf_admission_needs_a_sealed_idle_pool_with_stock() {
    use gacha::{accounts, instruction, Pool, SIZE};

    let (mut svm, authority, buyer) = fixture();
    let (pool, _) = initialize_inventory(&mut svm, &authority);
    let paid = initialize_paid(authority.pubkey(), authority.pubkey());
    submit(&mut svm, &authority, paid).unwrap();
    let ecvrf_config = pda(gacha::ID, &[b"ecvrf-config", pool.as_ref()]);
    let configure = ix(
        gacha::ID,
        accounts::ConfigureEcvrf {
            admin: authority.pubkey(),
            ecvrf_config,
            pool,
            inventory: Some(pool),
            machine: None,
            system_program: system_program::ID,
        },
        instruction::ConfigureEcvrf {
            deployment: [1; 32],
            public_key: hex(&fixed_vector()["publicKey"]),
        },
    );
    submit(&mut svm, &authority, configure).unwrap();

    let request_id = [7; 16];
    let receipt = pda(
        gacha::ID,
        &[
            b"ticket",
            pool.as_ref(),
            buyer.pubkey().as_ref(),
            &request_id,
        ],
    );
    let request = ix(
        gacha::ID,
        accounts::RequestEcvrf {
            buyer: buyer.pubkey(),
            receipt,
            record: pda(gacha::ID, &[b"ecvrf-record", receipt.as_ref()]),
            ecvrf_config,
            instructions: sysvar::instructions::ID,
            inventory: Some(pool),
            config: Some(pda(payments::ID, &[b"paid-config"])),
            machine: None,
            payment_mint: None,
            buyer_token: None,
            escrow_token: None,
            token_program: None,
            system_program: system_program::ID,
        },
        instruction::RequestEcvrf {
            pool_key: pool,
            request_id,
            quote: vec![],
        },
    );
    let earlier = Pubkey::new_unique();
    // Web maps these codes, so they are written out. An idle pool with stock reaches quote parsing.
    for (seeded, settled, available, code) in [
        (SIZE - 1, 1, 1, 7002),
        (SIZE, 1, 0, 7003),
        (SIZE, 0, 1, 7005),
        (SIZE, 1, 1, payments::DrawError::MalformedQuote.into()),
    ] {
        let state = Pool {
            admin: authority.pubkey(),
            seeded,
            settled,
            root: [0; 32],
            available,
            queue: vec![earlier],
        };
        store(&mut svm, pool, &state, 0);
        rejected(submit(&mut svm, &buyer, request.clone()), code);
        assert!(svm.get_account(&receipt).is_none());
        svm.expire_blockhash();
    }
}

#[test]
fn ecvrf_settlement_and_refund_switch_at_the_deadline_slot() {
    use gacha::{
        accounts,
        ecvrf::EcvrfRecord,
        instruction,
        machine::{Ticket, TicketState},
        Pool,
    };

    let fixed = fixed_vector();
    let key = |name: &str| fixed[name].as_str().unwrap().parse::<Pubkey>().unwrap();
    let number = |name: &str| fixed[name].as_str().unwrap().parse::<u64>().unwrap();
    let (mut svm, authority, _) = fixture();
    let (pool, collection) = initialize_inventory(&mut svm, &authority);
    assert_eq!(pool, key("pool"));
    let buyer = key("buyer");
    svm.airdrop(&buyer, 1_000_000).unwrap();
    let asset = key("asset");
    let serial: u8 = fixed["position"].as_u64().unwrap().try_into().unwrap();
    // Coins are created in order, and the recorded draw can win any of them.
    let before = Pool {
        seeded: serial - 1,
        ..read(&svm, pool)
    };
    store(&mut svm, pool, &before, 0);
    submit(
        &mut svm,
        &authority,
        ix(
            gacha::ID,
            accounts::Seed {
                admin: authority.pubkey(),
                pool,
                asset,
                collection,
                core_program: mpl_core::ID,
                system_program: system_program::ID,
            },
            instruction::Seed {
                serial,
                name: "Theron Owl".into(),
                metadata_hash: [1; 32],
            },
        ),
    )
    .unwrap();

    let request_id = hex::<16>(&fixed["nonce"]);
    let (receipt, bump) = Pubkey::find_program_address(
        &[b"ticket", pool.as_ref(), buyer.as_ref(), &request_id],
        &gacha::ID,
    );
    assert_eq!(receipt, key("ticket"));
    let record = pda(gacha::ID, &[b"ecvrf-record", receipt.as_ref()]);
    let accepted_slot = number("acceptedSlot");
    let timeout = number("timeout");
    let deadline = accepted_slot + timeout;
    let available = fixed["masks"][0].as_str().unwrap().parse().unwrap();
    let amount = number("amount");
    // Use the pinned admission snapshot and proof, with a real Core asset created above.
    store(
        &mut svm,
        pool,
        &Pool {
            admin: authority.pubkey(),
            seeded: gacha::SIZE,
            settled: 0,
            root: hex(&fixed["root"]),
            available,
            queue: vec![receipt],
        },
        0,
    );
    store(
        &mut svm,
        receipt,
        &Ticket {
            pool,
            buyer,
            request_id,
            bump,
            odds_version: number("oddsVersion"),
            seed: hex(&fixed["seed"]),
            randomness: record,
            deadline_slot: deadline,
            payment_mint: key("currency"),
            amount,
            treasury: key("proceeds"),
            claimed: false,
            state: TicketState::Pending,
            asset: Pubkey::default(),
            tier: 0,
            position: 0,
            declared_value: 0,
            buyback_amount: 0,
            buyback_until: 0,
            available_before: [available, 0, 0, 0],
            weights: [1, 0, 0, 0],
        },
        amount,
    );
    store(
        &mut svm,
        record,
        &EcvrfRecord {
            receipt,
            deployment: hex(&fixed["deployment"]),
            public_key: hex(&fixed["publicKey"]),
            root: hex(&fixed["root"]),
            snapshot: hex(&fixed["snapshot"]),
            quote_digest: hex(&fixed["quoteDigest"]),
            accepted_slot,
            timeout,
            pool_mint: key("poolMint"),
            pool_price: number("poolPrice"),
            settlement: None,
        },
        0,
    );

    let settle = ix(
        gacha::ID,
        accounts::SettleEcvrf {
            payer: authority.pubkey(),
            receipt,
            record,
            buyer,
            inventory: Some(pool),
            machine: None,
            prize: None,
            rent_payer: None,
            core: accounts::CoreAsset {
                asset,
                core_program: mpl_core::ID,
                collection: Some(collection),
            },
            system_program: system_program::ID,
        },
        instruction::SettleEcvrf {
            proof: hex(&fixed["proof"]),
        },
    );
    let refund = ix(
        gacha::ID,
        accounts::RefundEcvrf {
            receipt,
            record,
            inventory: Some(pool),
            machine: None,
        },
        instruction::RefundEcvrf {},
    );
    let slot_hash = hex(&fixed["slotHash"]);
    set_slot_hashes(&mut svm, &[(accepted_slot, slot_hash)]);
    let outcome = |svm: &LiteSVM| {
        let ticket = svm.get_account(&receipt).unwrap();
        let ticket = Ticket::try_deserialize(&mut ticket.data.as_slice()).unwrap();
        let proof = svm.get_account(&record).unwrap();
        let proof = EcvrfRecord::try_deserialize(&mut proof.data.as_slice()).unwrap();
        let core = svm.get_account(&asset).unwrap();
        let core = mpl_core::accounts::BaseAssetV1::from_bytes(&core.data).unwrap();
        let inventory = svm.get_account(&pool).unwrap();
        let inventory = Pool::try_deserialize(&mut inventory.data.as_slice()).unwrap();
        (
            ticket.state,
            proof.settlement.map(|settlement| settlement.slot),
            core.owner,
            inventory.queue,
        )
    };

    for slot in [deadline - 1, deadline, deadline + 1] {
        let mut branch = svm.clone();
        branch.warp_to_slot(slot);
        let invalid_state = 7017;
        if slot < deadline {
            rejected(
                submit(&mut branch, &authority, refund.clone()),
                invalid_state,
            );
            assert!(outcome(&branch) == (TicketState::Pending, None, pool, vec![receipt]));
            submit(&mut branch, &authority, settle.clone()).unwrap();
            assert!(outcome(&branch) == (TicketState::Won, Some(slot), buyer, vec![receipt]));
            let settled = branch.get_account(&record).unwrap();
            let settled = EcvrfRecord::try_deserialize(&mut settled.data.as_slice()).unwrap();
            let settled = settled.settlement.unwrap();
            assert_eq!(settled.slot_hash, slot_hash);
            assert_eq!(settled.output, hex(&fixed["output"]));
            assert_eq!(settled.commitment, hex(&fixed["commitment"]));
            // The deadline does not reopen a settled purchase.
            branch.warp_to_slot(deadline);
            branch.expire_blockhash();
            rejected(
                submit(&mut branch, &authority, refund.clone()),
                invalid_state,
            );
            assert!(outcome(&branch) == (TicketState::Won, Some(slot), buyer, vec![receipt]));
        } else {
            rejected(
                submit(&mut branch, &authority, settle.clone()),
                invalid_state,
            );
            assert!(outcome(&branch) == (TicketState::Pending, None, pool, vec![receipt]));
            submit(&mut branch, &authority, refund.clone()).unwrap();
            assert!(outcome(&branch) == (TicketState::Refunded, None, pool, vec![]));
        }
        println!("ECVRF deadline slot {slot} (deadline {deadline}): settlement and refund matched");
    }
}

const PROVER: SecretKey = SecretKey([79; 32]);
const DEPLOYMENT: [u8; 32] = [97; 32];
const REQUEST_ID: [u8; 16] = [7; 16];
const ENTROPY_UNAVAILABLE: u32 = 7020;
const WRONG_PROOF: u32 = 7007;
const INVALID_POLICY: u32 = 7009;
const DRAW_IN_PROGRESS: u32 = 7010;
const PAUSED: u32 = 7011;
const INVALID_STATE: u32 = 7017;
/// `SystemError::AccountAlreadyInUse`, from creating a ticket at an existing address.
const TICKET_EXISTS: u32 = 0;

fn policy(timeout_slots: u64) -> gacha::machine::Policy {
    gacha::machine::Policy {
        weights: [80, 15, 4, 1],
        buyback_bps: 2500,
        timeout_slots,
    }
}

/// A mint with six decimals for the machine price.
fn currency(svm: &mut LiteSVM) -> Pubkey {
    let mint = Pubkey::new_unique();
    let mut data = vec![0; spl_token_interface::state::Mint::LEN];
    spl_token_interface::state::Mint {
        decimals: 6,
        is_initialized: true,
        ..Default::default()
    }
    .pack_into_slice(&mut data);
    let mut account = svm.get_account(&sysvar::slot_hashes::ID).unwrap();
    account.lamports = svm.minimum_balance_for_rent_exemption(data.len());
    account.owner = spl_token_interface::ID;
    account.data = data;
    svm.set_account(mint, account).unwrap();
    mint
}

fn create_machine(authority: Pubkey, mint: Pubkey, id: u64, timeout: u64) -> (Pubkey, Instruction) {
    let pool = pda(gacha::ID, &[b"machine", &id.to_le_bytes()]);
    let create = ix(
        gacha::ID,
        gacha::accounts::CreateMachine {
            payer: authority,
            authority,
            program: gacha::ID,
            program_data: get_program_data_address(&gacha::ID),
            pool,
            currency_mint: mint,
            system_program: system_program::ID,
        },
        gacha::instruction::CreateMachine {
            pool_id: id,
            admin: authority,
            quote_signer: authority,
            treasury: authority,
            price: 120_000,
            policy: policy(timeout),
        },
    );
    (pool, create)
}

fn configure_machine(admin: Pubkey, pool: Pubkey) -> Instruction {
    ix(
        gacha::ID,
        gacha::accounts::ConfigureEcvrf {
            admin,
            ecvrf_config: pda(gacha::ID, &[b"ecvrf-config", pool.as_ref()]),
            pool,
            inventory: None,
            machine: Some(pool),
            system_program: system_program::ID,
        },
        gacha::instruction::ConfigureEcvrf {
            deployment: DEPLOYMENT,
            public_key: PROVER.public_key().0,
        },
    )
}

/// A purchase from a machine with an empty quote, and its ticket address.
fn request_machine(buyer: Pubkey, pool: Pubkey, request_id: [u8; 16]) -> (Pubkey, Instruction) {
    let receipt = pda(
        gacha::ID,
        &[b"ticket", pool.as_ref(), buyer.as_ref(), &request_id],
    );
    let request = ix(
        gacha::ID,
        gacha::accounts::RequestEcvrf {
            buyer,
            receipt,
            record: pda(gacha::ID, &[b"ecvrf-record", receipt.as_ref()]),
            ecvrf_config: pda(gacha::ID, &[b"ecvrf-config", pool.as_ref()]),
            instructions: sysvar::instructions::ID,
            inventory: None,
            config: None,
            machine: Some(pool),
            payment_mint: None,
            buyer_token: None,
            escrow_token: None,
            token_program: None,
            system_program: system_program::ID,
        },
        gacha::instruction::RequestEcvrf {
            pool_key: pool,
            request_id,
            quote: vec![],
        },
    );
    (receipt, request)
}

fn read<T: AccountDeserialize>(svm: &LiteSVM, address: Pubkey) -> T {
    T::try_deserialize(&mut svm.get_account(&address).unwrap().data.as_slice()).unwrap()
}

/// A pending purchase from a machine that holds one real Core asset, so every valid proof wins it.
struct Purchase {
    svm: LiteSVM,
    authority: Keypair,
    accepted_slot: u64,
    pool: Pubkey,
    receipt: Pubkey,
    record: Pubkey,
    wallet: Keypair,
    buyer: Pubkey,
    prize: Pubkey,
    asset: Pubkey,
}

impl Purchase {
    fn new(timeout: u64, accepted_slot: u64) -> Self {
        Self::with_request_id(timeout, accepted_slot, REQUEST_ID)
    }

    fn with_request_id(timeout: u64, accepted_slot: u64, request_id: [u8; 16]) -> Self {
        use gacha::{
            ecvrf::EcvrfRecord,
            machine::{Machine, Ticket, TicketState},
        };
        use mpl_core::instructions::{CreateV2, CreateV2InstructionArgs};

        let (mut svm, authority, wallet) = fixture();
        let admin = authority.pubkey();
        let buyer = wallet.pubkey();
        let mint = currency(&mut svm);
        let (pool, create) = create_machine(admin, mint, 7, timeout);
        submit_all(
            &mut svm,
            &[&authority],
            &[create, configure_machine(admin, pool)],
        )
        .unwrap();
        let asset = Keypair::new();
        let prize = pda(gacha::ID, &[b"prize", pool.as_ref(), &[0], &[0]]);
        let create_asset = CreateV2 {
            asset: asset.pubkey(),
            collection: None,
            authority: None,
            payer: admin,
            owner: Some(admin),
            update_authority: Some(pool),
            system_program: system_program::ID,
            log_wrapper: None,
        }
        .instruction(CreateV2InstructionArgs {
            data_state: mpl_core::types::DataState::AccountState,
            name: "Draw prize".into(),
            uri: "https://example.org/prize".into(),
            plugins: None,
            external_plugin_adapters: None,
        });
        let register = ix(
            gacha::ID,
            gacha::accounts::RegisterPrize {
                payer: admin,
                admin,
                pool,
                prize,
                core: gacha::accounts::CoreAsset {
                    asset: asset.pubkey(),
                    core_program: mpl_core::ID,
                    collection: None,
                },
                system_program: system_program::ID,
            },
            gacha::instruction::RegisterPrize {
                tier: 0,
                position: 0,
                declared_value: 200_000,
            },
        );
        submit_all(&mut svm, &[&authority, &asset], &[create_asset, register]).unwrap();

        // LiteSVM runs without the Ed25519 program, so the admission is stored as state.
        let mut machine: Machine = read(&svm, pool);
        let (receipt, bump) = Pubkey::find_program_address(
            &[b"ticket", pool.as_ref(), buyer.as_ref(), &request_id],
            &gacha::ID,
        );
        let record = pda(gacha::ID, &[b"ecvrf-record", receipt.as_ref()]);
        let snapshot = digest(&[
            b"luster/gacha/ecvrf/snapshot/1",
            &[1],
            &[0; 32],
            &machine.version.to_le_bytes(),
            &machine.available.map(u128::to_le_bytes).concat(),
            &machine.policy.weights.map(u32::to_le_bytes).concat(),
        ]);
        let binding = digest(&[
            b"luster/gacha/ecvrf/quote/1",
            gacha::ID.as_ref(),
            &DEPLOYMENT,
            pool.as_ref(),
            receipt.as_ref(),
            buyer.as_ref(),
            &request_id,
            &PROVER.public_key().0,
            &snapshot,
            admin.as_ref(),
            &timeout.to_le_bytes(),
            mint.as_ref(),
            &machine.price.to_le_bytes(),
        ]);
        let quote_digest = [5; 32];
        let ticket = Ticket {
            pool,
            buyer,
            request_id,
            bump,
            odds_version: machine.version,
            seed: digest(&[
                b"luster/gacha/ecvrf/admission/2",
                &binding,
                &quote_digest,
                &accepted_slot.to_le_bytes(),
            ]),
            randomness: record,
            deadline_slot: accepted_slot + timeout,
            payment_mint: payments::NATIVE_MINT,
            amount: machine.price,
            treasury: admin,
            claimed: false,
            state: TicketState::Pending,
            asset: Pubkey::default(),
            tier: 0,
            position: 0,
            declared_value: 0,
            buyback_amount: 0,
            buyback_until: 0,
            available_before: machine.available,
            weights: machine.policy.weights,
        };
        let proof_record = EcvrfRecord {
            receipt,
            deployment: DEPLOYMENT,
            public_key: PROVER.public_key().0,
            root: [0; 32],
            snapshot,
            quote_digest,
            accepted_slot,
            timeout,
            pool_mint: mint,
            pool_price: machine.price,
            settlement: None,
        };
        machine.pending = Some(receipt);
        store(&mut svm, pool, &machine, 0);
        store(&mut svm, receipt, &ticket, machine.price);
        store(&mut svm, record, &proof_record, 0);
        Self {
            svm,
            authority,
            accepted_slot,
            pool,
            receipt,
            record,
            wallet,
            buyer,
            prize,
            asset: asset.pubkey(),
        }
    }

    /// The same purchase on another ledger.
    fn fork(&self) -> Self {
        Self {
            svm: self.svm.clone(),
            authority: self.authority.insecure_clone(),
            wallet: self.wallet.insecure_clone(),
            ..*self
        }
    }

    /// Moves to `slot` with the given SlotHashes rows.
    fn at(&mut self, slot: u64, rows: &[(u64, [u8; 32])]) {
        self.svm.warp_to_slot(slot);
        set_slot_hashes(&mut self.svm, rows);
        self.svm.expire_blockhash();
    }

    fn input(&self, slot_hash: [u8; 32]) -> [u8; 32] {
        let ticket: gacha::machine::Ticket = read(&self.svm, self.receipt);
        digest(&[b"luster/gacha/ecvrf/input/2", &ticket.seed, &slot_hash])
    }

    /// Settles with the proof of an input that contains `slot_hash`.
    fn settle(&mut self, slot_hash: [u8; 32]) -> TransactionResult {
        self.settle_with_rent_payer(slot_hash, self.authority.pubkey())
    }

    fn settle_with_rent_payer(
        &mut self,
        slot_hash: [u8; 32],
        rent_payer: Pubkey,
    ) -> TransactionResult {
        let settle = ix(
            gacha::ID,
            gacha::accounts::SettleEcvrf {
                payer: self.authority.pubkey(),
                receipt: self.receipt,
                record: self.record,
                buyer: self.buyer,
                inventory: None,
                machine: Some(self.pool),
                prize: Some(self.prize),
                rent_payer: Some(rent_payer),
                core: gacha::accounts::CoreAsset {
                    asset: self.asset,
                    core_program: mpl_core::ID,
                    collection: None,
                },
                system_program: system_program::ID,
            },
            gacha::instruction::SettleEcvrf {
                proof: PROVER.prove(&self.input(slot_hash)).0,
            },
        );
        submit(&mut self.svm, &self.authority, settle)
    }

    fn refund(&mut self) -> TransactionResult {
        let refund = ix(
            gacha::ID,
            gacha::accounts::RefundEcvrf {
                receipt: self.receipt,
                record: self.record,
                inventory: None,
                machine: Some(self.pool),
            },
            gacha::instruction::RefundEcvrf {},
        );
        submit(&mut self.svm, &self.authority, refund)
    }

    /// Requests a purchase for the same buyer. The authority pays the transaction fee, so a
    /// rejection leaves the buyer's balance unchanged.
    fn request(&mut self, request_id: [u8; 16]) -> TransactionResult {
        let (_, request) = request_machine(self.buyer, self.pool, request_id);
        submit_all(&mut self.svm, &[&self.authority, &self.wallet], &[request])
    }

    fn reject(&mut self, slot_hash: [u8; 32], code: u32) {
        self.unchanged(code, |draw| draw.settle(slot_hash));
    }

    /// Expects `act` to fail with `code` and to change none of the purchase's accounts.
    fn unchanged(&mut self, code: u32, act: impl FnOnce(&mut Self) -> TransactionResult) {
        self.unchanged_at(0, code, act);
    }

    fn unchanged_at(
        &mut self,
        index: u8,
        code: u32,
        act: impl FnOnce(&mut Self) -> TransactionResult,
    ) {
        let watched = [
            self.pool,
            self.receipt,
            self.record,
            self.prize,
            self.asset,
            self.buyer,
        ];
        let before = watched.map(|address| self.svm.get_account(&address));
        rejected_at(act(self), index, code);
        let after = watched.map(|address| self.svm.get_account(&address));
        assert_eq!(after, before);
        self.svm.expire_blockhash();
    }

    /// Settles, checks the recorded result and returns the commitment.
    fn win(&mut self, slot_hash: [u8; 32]) -> [u8; 32] {
        let input = self.input(slot_hash);
        let units = self.settle(slot_hash).unwrap().compute_units_consumed;
        let ticket: gacha::machine::Ticket = read(&self.svm, self.receipt);
        assert!(ticket.state == gacha::machine::TicketState::Won);
        let asset = self.svm.get_account(&self.asset).unwrap();
        let asset = mpl_core::accounts::BaseAssetV1::from_bytes(&asset.data).unwrap();
        assert_eq!(asset.owner, self.buyer);
        let record: gacha::ecvrf::EcvrfRecord = read(&self.svm, self.record);
        let settled = record.settlement.unwrap();
        assert_eq!(settled.slot_hash, slot_hash);
        assert_eq!(
            settled.commitment,
            digest(&[
                b"luster/gacha/ecvrf/commit/2",
                gacha::ID.as_ref(),
                &DEPLOYMENT,
                self.pool.as_ref(),
                self.receipt.as_ref(),
                &PROVER.public_key().0,
                &input,
                &record.snapshot,
                &PROVER.prove(&input).0,
                &settled.output,
                &[0],
                &[0],
                self.asset.as_ref(),
            ])
        );
        println!(
            "ECVRF weighted settlement {} slots after admission used {units} CU",
            settled.slot - self.accepted_slot
        );
        settled.commitment
    }
}

fn close_ticket(receipt: Pubkey, record: Pubkey, buyer: Pubkey) -> Instruction {
    let event_authority = pda(gacha::ID, &[b"__event_authority"]);
    Instruction {
        program_id: gacha::ID,
        accounts: vec![
            AccountMeta::new(receipt, false),
            AccountMeta::new(record, false),
            AccountMeta::new(buyer, false),
            AccountMeta::new_readonly(event_authority, false),
            AccountMeta::new_readonly(gacha::ID, false),
        ],
        data: digest(&[b"global:close_ecvrf_ticket"])[..8].to_vec(),
    }
}

#[test]
fn close_requires_claim_and_returns_both_rents() {
    use gacha::{machine::Ticket, InventoryError};

    let mut nonce = REQUEST_ID;
    nonce[..8].copy_from_slice(&(-1_i64).to_le_bytes());
    let mut order = Purchase::with_request_id(96, 1_000, nonce);
    let close = close_ticket(order.receipt, order.record, order.buyer);
    order.at(1_096, &[]);
    order.unchanged(InventoryError::InvalidState.into(), |order| {
        submit(&mut order.svm, &order.authority, close.clone())
    });
    order.refund().unwrap();
    order.unchanged(InventoryError::InvalidState.into(), |order| {
        submit(&mut order.svm, &order.authority, close.clone())
    });

    // Start with a claimed pre-update ticket and verify that only the buyer receives rent.
    let mut ticket: Ticket = read(&order.svm, order.receipt);
    ticket.claimed = true;
    store(&mut order.svm, order.receipt, &ticket, 0);
    let before = order.svm.get_balance(&order.buyer).unwrap();
    let rent = order.svm.minimum_balance_for_rent_exemption(381)
        + order.svm.minimum_balance_for_rent_exemption(505);

    order.at(ticket.deadline_slot + 256, &[]);
    order.unchanged(InventoryError::CloseNotReady.into(), |order| {
        submit(&mut order.svm, &order.authority, close.clone())
    });
    order.at(ticket.deadline_slot + 257, &[]);

    // The transfer revives only an empty system account, so the claim cannot read the closed ticket.
    let revive = solana_system_interface::instruction::transfer(
        &order.authority.pubkey(),
        &order.receipt,
        order.svm.minimum_balance_for_rent_exemption(0),
    );
    let claim = ix(
        gacha::ID,
        gacha::accounts::ClaimPayment {
            pool: order.pool,
            receipt: order.receipt,
            buyer: order.buyer,
            recipient: order.buyer,
            payment_mint: None,
            escrow_token: None,
            recipient_token: None,
            token_program: None,
        },
        gacha::instruction::ClaimPayment {},
    );
    order.unchanged_at(
        2,
        anchor_lang::error::ErrorCode::AccountOwnedByWrongProgram.into(),
        |order| {
            submit_all(
                &mut order.svm,
                &[&order.authority],
                &[close.clone(), revive.clone(), claim],
            )
        },
    );
    let mut revived = order.fork();
    submit_all(
        &mut revived.svm,
        &[&revived.authority],
        &[close.clone(), revive],
    )
    .unwrap();
    let empty = revived.svm.get_account(&order.receipt).unwrap();
    assert_eq!((empty.owner, empty.data.len()), (system_program::ID, 0));

    // The program ignores bytes after the arguments. Readers of the history must accept them as well.
    let mut extended = close.clone();
    extended.data.push(0);
    let mut fork = order.fork();
    submit(&mut fork.svm, &fork.authority, extended).unwrap();
    assert_eq!(fork.svm.get_balance(&order.buyer), Some(before + rent));
    assert_eq!(fork.svm.get_account(&order.receipt), None);

    submit(&mut order.svm, &order.authority, close.clone()).unwrap();
    assert_eq!(order.svm.get_balance(&order.buyer), Some(before + rent));
    assert_eq!(order.svm.get_account(&order.receipt), None);
    assert_eq!(order.svm.get_account(&order.record), None);

    order.svm.expire_blockhash();
    use anchor_lang::error::ErrorCode::AccountNotInitialized;
    rejected(
        submit(&mut order.svm, &order.authority, close),
        AccountNotInitialized.into(),
    );
}

#[test]
fn close_respects_quote_and_buyback_deadlines() {
    use anchor_lang::prelude::Clock;
    use gacha::{
        machine::{Ticket, TicketState},
        InventoryError,
    };

    const NOW: i64 = 2_000_000_000;
    const FUTURE_ID_HORIZON: i64 = 3_153_600_000;
    for expires_at in [NOW, NOW + FUTURE_ID_HORIZON, NOW + FUTURE_ID_HORIZON + 1] {
        let mut nonce = REQUEST_ID;
        nonce[..8].copy_from_slice(&expires_at.to_le_bytes());
        let mut order = Purchase::with_request_id(96, 1_000, nonce);
        order.at(1_001, &ledger([1_000]));
        order.win(bank_hash(1_000));
        let mut ticket: Ticket = read(&order.svm, order.receipt);
        ticket.claimed = true;
        store(&mut order.svm, order.receipt, &ticket, 0);
        let close = close_ticket(order.receipt, order.record, order.buyer);

        order.at(ticket.buyback_until, &[]);
        let mut clock: Clock = order.svm.get_sysvar();
        clock.unix_timestamp = NOW;
        order.svm.set_sysvar(&clock);
        order.unchanged(InventoryError::CloseNotReady.into(), |order| {
            submit(&mut order.svm, &order.authority, close.clone())
        });
        let mut bought_back = order.fork();
        ticket.state = TicketState::BoughtBack;
        store(&mut bought_back.svm, order.receipt, &ticket, 0);
        let close_bought_back = submit(&mut bought_back.svm, &bought_back.authority, close.clone());
        if expires_at == NOW + FUTURE_ID_HORIZON + 1 {
            close_bought_back.unwrap();
        } else {
            rejected(close_bought_back, InventoryError::CloseNotReady.into());
        }

        clock.slot += 1;
        order.svm.set_sysvar(&clock);
        if expires_at <= NOW + FUTURE_ID_HORIZON {
            order.unchanged(InventoryError::CloseNotReady.into(), |order| {
                submit(&mut order.svm, &order.authority, close.clone())
            });
            clock.unix_timestamp = expires_at + 1;
            order.svm.set_sysvar(&clock);
        }
        let wrong_buyer = close_ticket(order.receipt, order.record, order.authority.pubkey());
        order.unchanged(InventoryError::InvalidPayment.into(), |order| {
            submit(&mut order.svm, &order.authority, wrong_buyer)
        });
        let other = Purchase::new(96, 1_000);
        let wrong_record = other.svm.get_account(&other.record).unwrap();
        order.svm.set_account(other.record, wrong_record).unwrap();
        let wrong_record = close_ticket(order.receipt, other.record, order.buyer);
        order.unchanged(InventoryError::WrongProof.into(), |order| {
            submit(&mut order.svm, &order.authority, wrong_record)
        });
        submit(&mut order.svm, &order.authority, close).unwrap();
    }
}

#[test]
fn settlement_needs_the_hash_of_the_admission_slot() {
    let accepted = 1000;
    let mut draw = Purchase::new(96, accepted);
    let hash = bank_hash(accepted);
    for (slot, rows) in [
        // A purchase and its settlement in one slot. The newest row is the parent slot.
        (accepted, ledger((488..accepted).rev())),
        (accepted + 1, vec![]),
        (accepted + 3, ledger([1002, 1001, 999, 998])),
        (accepted + 90, ledger((accepted + 1..=accepted + 512).rev())),
    ] {
        draw.at(slot, &rows);
        draw.reject(hash, ENTROPY_UNAVAILABLE);
    }
    draw.at(accepted + 1, &ledger((489..=accepted).rev()));
    for other in [bank_hash(accepted - 1), [0; 32]] {
        draw.reject(other, WRONG_PROOF);
    }
    draw.win(hash);
}

#[test]
fn settlement_finds_the_admission_slot_among_skipped_slots() {
    let mut draw = Purchase::new(96, 1000);
    draw.at(1041, &ledger([1040, 1007, 1000, 640]));
    draw.win(bank_hash(1000));
}

#[test]
fn another_hash_for_the_same_slot_is_another_draw() {
    let mut first = Purchase::new(96, 1000);
    let mut second = first.fork();
    let hashes = [[1; 32], [2; 32]];
    first.at(1001, &[(1000, hashes[0])]);
    second.at(1001, &[(1000, hashes[1])]);
    let seed = |draw: &Purchase| read::<gacha::machine::Ticket>(&draw.svm, draw.receipt).seed;
    assert_eq!(seed(&first), seed(&second));
    first.reject(hashes[1], WRONG_PROOF);
    second.reject(hashes[0], WRONG_PROOF);
    assert_ne!(first.win(hashes[0]), second.win(hashes[1]));
}

#[test]
fn a_256_slot_deadline_settles_until_its_last_slot() {
    let accepted = 1000;
    let mut last = Purchase::new(256, accepted);
    let mut late = last.fork();
    // A chain without skipped slots, which evicts rows fastest.
    let full = |slot: u64| ledger((slot - 512..slot).rev());
    last.at(accepted + 255, &full(accepted + 255));
    last.win(bank_hash(accepted));
    late.at(accepted + 256, &full(accepted + 256));
    late.reject(bank_hash(accepted), INVALID_STATE);
}

#[test]
fn a_finished_purchase_is_neither_refunded_nor_requested_again() {
    use gacha::machine::{Ticket, TicketState};

    let accepted = 1000;
    let deadline = accepted + 96;
    let mut won = Purchase::new(96, accepted);
    let mut refunded = won.fork();
    let another_id = [8; 16];

    won.at(deadline - 1, &ledger([accepted]));
    won.unchanged(TICKET_EXISTS, |draw| draw.request(REQUEST_ID));
    // A new ID passes account creation and reaches the state of the machine.
    won.unchanged(DRAW_IN_PROGRESS, |draw| draw.request(another_id));
    let registered = won.svm.get_account(&won.prize).unwrap();
    won.win(bank_hash(accepted));
    // A buyback can register the position again. The entry is back here, so the settled ticket and
    // its record refuse the second settlement, which has every account and is before the deadline.
    let mut again = won.fork();
    again.at(deadline - 1, &ledger([accepted]));
    again.svm.set_account(again.prize, registered).unwrap();
    again.unchanged(INVALID_STATE, |draw| draw.settle(bank_hash(accepted)));
    refunded.at(deadline, &ledger([accepted]));
    refunded.refund().unwrap();

    for (mut draw, state) in [(won, TicketState::Won), (refunded, TicketState::Refunded)] {
        draw.at(deadline, &ledger([accepted]));
        draw.unchanged(INVALID_STATE, Purchase::refund);
        draw.unchanged(TICKET_EXISTS, |draw| draw.request(REQUEST_ID));
        // `create_machine` leaves the machine paused.
        draw.unchanged(PAUSED, |draw| draw.request(another_id));
        assert!(read::<Ticket>(&draw.svm, draw.receipt).state == state);
    }
}

#[test]
fn settlement_returns_the_registry_rent_to_the_wallet_that_paid_it() {
    use gacha::{machine::Prize, InventoryError};

    let accepted = 1000;
    let mut draw = Purchase::new(96, accepted);
    // A buyback records the wallet that sold the prize as the payer of the new registry entry.
    let seller = Pubkey::new_unique();
    let mut entry: Prize = read(&draw.svm, draw.prize);
    entry.rent_payer = seller;
    store(&mut draw.svm, draw.prize, &entry, 0);
    let rent = draw.svm.get_balance(&draw.prize).unwrap();
    let hash = bank_hash(accepted);
    draw.at(accepted + 1, &ledger([accepted]));
    draw.reject(hash, InventoryError::InvalidPrize.into());
    draw.settle_with_rent_payer(hash, seller).unwrap();
    assert_eq!(draw.svm.get_balance(&seller), Some(rent));
    assert_eq!(draw.svm.get_account(&draw.prize), None);
}

#[test]
fn a_deadline_over_256_slots_is_refused_at_setup_and_admission() {
    use gacha::{accounts, instruction, machine::Machine};

    let (mut svm, authority, buyer) = fixture();
    let admin = authority.pubkey();
    let mint = currency(&mut svm);
    let (pool, create) = create_machine(admin, mint, 1, 257);
    rejected(submit(&mut svm, &authority, create), INVALID_POLICY);
    assert!(svm.get_account(&pool).is_none());
    let (_, create) = create_machine(admin, mint, 1, 256);
    submit(&mut svm, &authority, create).unwrap();
    let update = |timeout| {
        ix(
            gacha::ID,
            accounts::ManageMachine { admin, pool },
            instruction::UpdateMachine {
                admin,
                quote_signer: admin,
                treasury: admin,
                policy: policy(timeout),
                paused: false,
            },
        )
    };
    let before = svm.get_account(&pool);
    rejected(submit(&mut svm, &authority, update(257)), INVALID_POLICY);
    assert_eq!(svm.get_account(&pool), before);
    submit(&mut svm, &authority, update(256)).unwrap();

    submit(&mut svm, &authority, configure_machine(admin, pool)).unwrap();
    let (receipt, request) = request_machine(buyer.pubkey(), pool, REQUEST_ID);
    // Setup refuses 257 slots, so that machine is stored directly. An accepted deadline reaches
    // quote parsing.
    for (timeout, code) in [
        (257, INVALID_POLICY),
        (256, payments::DrawError::MalformedQuote.into()),
    ] {
        let mut machine: Machine = read(&svm, pool);
        machine.policy.timeout_slots = timeout;
        machine.available[0] = 1;
        store(&mut svm, pool, &machine, 0);
        rejected(submit(&mut svm, &buyer, request.clone()), code);
        assert!(svm.get_account(&receipt).is_none());
        svm.expire_blockhash();
    }
}

#[test]
fn inventory_seed_requires_admin_and_places_the_core_asset_in_pool_custody() {
    let (mut svm, authority, buyer) = fixture();
    let (pool, collection) = initialize_inventory(&mut svm, &authority);
    let account = svm.get_account(&collection).unwrap();
    assert_eq!(account.owner, mpl_core::ID);
    let created = mpl_core::accounts::BaseCollectionV1::from_bytes(&account.data).unwrap();
    assert_eq!(created.name, "Luster Coin Pack");
    let asset = pda(gacha::ID, &[b"coin", &[1]]);
    let seed = |admin| {
        ix(
            gacha::ID,
            gacha::accounts::Seed {
                admin,
                pool,
                asset,
                collection,
                core_program: mpl_core::ID,
                system_program: system_program::ID,
            },
            gacha::instruction::Seed {
                serial: 1,
                name: "Coin 1".into(),
                metadata_hash: [1; 32],
            },
        )
    };
    let before = svm.get_account(&pool).unwrap();
    rejected(
        submit(&mut svm, &buyer, seed(buyer.pubkey())),
        anchor_lang::error::ErrorCode::ConstraintHasOne.into(),
    );
    assert_eq!(svm.get_account(&pool).unwrap(), before);
    assert!(svm.get_account(&asset).is_none());
    submit(&mut svm, &authority, seed(authority.pubkey())).unwrap();
    let account = svm.get_account(&asset).unwrap();
    assert_eq!(account.owner, mpl_core::ID);
    let coin = mpl_core::accounts::BaseAssetV1::from_bytes(&account.data).unwrap();
    assert_eq!(coin.owner, pool);
    assert_eq!(
        coin.update_authority,
        mpl_core::types::UpdateAuthority::Collection(collection)
    );
    let account = svm.get_account(&pool).unwrap();
    let state = gacha::Pool::try_deserialize(&mut account.data.as_slice()).unwrap();
    assert_eq!(
        (state.seeded, state.admin, state.available),
        (1, authority.pubkey(), 0)
    );
}

#[test]
fn market_collection_offer_locks_principal_and_only_the_bidder_can_cancel_before_expiry() {
    let (mut svm, authority, buyer) = fixture();
    let (_, collection) = initialize_inventory(&mut svm, &authority);
    let market = pda(marketplace::ID, &[b"market"]);
    let initialize = ix(
        marketplace::ID,
        marketplace::accounts::Initialize {
            authority: authority.pubkey(),
            program: marketplace::ID,
            program_data: get_program_data_address(&marketplace::ID),
            market,
            system_program: system_program::ID,
        },
        marketplace::instruction::Initialize {
            policy: marketplace::Policy {
                admin: authority.pubkey(),
                treasury: authority.pubkey(),
                fee_bps: 250,
                paused: false,
                payment_mints: vec![],
            },
        },
    );
    submit(&mut svm, &authority, initialize).unwrap();
    let nonce = 7_u64;
    let offer = pda(
        marketplace::ID,
        &[b"offer", buyer.pubkey().as_ref(), &nonce.to_le_bytes()],
    );
    let funds = || marketplace::accounts::OfferFunds {
        currency: marketplace::accounts::Currency {
            mint: None,
            token_program: None,
        },
        buyer_token: None,
        vault: None,
    };
    let price = 100_003;
    let make = ix(
        marketplace::ID,
        marketplace::accounts::MakeOffer {
            buyer: buyer.pubkey(),
            market,
            target: collection,
            offer,
            funds: funds(),
            system_program: system_program::ID,
        },
        marketplace::instruction::MakeOffer {
            nonce,
            collection_bid: true,
            price,
            expiry: i64::MAX,
        },
    );
    let balance = svm.get_balance(&buyer.pubkey()).unwrap();
    let deposit = submit(&mut svm, &buyer, make).unwrap();
    let escrow = svm.get_account(&offer).unwrap();
    assert_eq!(escrow.owner, marketplace::ID);
    assert_eq!(
        escrow.lamports,
        svm.minimum_balance_for_rent_exemption(escrow.data.len()) + price
    );
    assert_eq!(
        balance - svm.get_balance(&buyer.pubkey()).unwrap(),
        escrow.lamports + deposit.fee
    );
    let cancel = |caller| {
        ix(
            marketplace::ID,
            marketplace::accounts::WithdrawOffer {
                caller,
                buyer: buyer.pubkey(),
                offer,
                funds: funds(),
            },
            marketplace::instruction::CancelOffer {},
        )
    };
    rejected(
        submit(&mut svm, &authority, cancel(authority.pubkey())),
        marketplace::MarketError::Authority.into(),
    );
    assert_eq!(svm.get_account(&offer).unwrap(), escrow);
    let refund = submit(&mut svm, &buyer, cancel(buyer.pubkey())).unwrap();
    assert!(svm.get_account(&offer).is_none());
    assert_eq!(
        svm.get_balance(&buyer.pubkey()).unwrap(),
        balance - deposit.fee - refund.fee
    );
}
