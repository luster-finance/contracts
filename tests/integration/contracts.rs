use anchor_lang::solana_program::bpf_loader_upgradeable::{
    get_program_data_address, UpgradeableLoaderState,
};
use anchor_lang::{
    prelude::Pubkey, AccountDeserialize, AccountSerialize, InstructionData, Space, ToAccountMetas,
};
use litesvm::{
    types::{FailedTransactionMetadata, TransactionMetadata},
    LiteSVM,
};
use solana_instruction::{error::InstructionError, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_sdk_ids::system_program;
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
    let message = Message::new(&[ix], Some(&signer.pubkey()));
    svm.send_transaction(Transaction::new(&[signer], message, svm.latest_blockhash()))
        .map_err(Box::new)
}

fn pda(program: Pubkey, seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &program).0
}

fn rejected(result: TransactionResult, code: u32) {
    let failure = result.unwrap_err();
    assert_eq!(
        failure.err,
        TransactionError::InstructionError(0, InstructionError::Custom(code)),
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
            instructions: solana_sdk_ids::sysvar::instructions::ID,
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
                serial: fixed["position"].as_u64().unwrap().try_into().unwrap(),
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
            seed: hex(&fixed["input"]),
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

#[test]
fn inventory_seed_requires_admin_and_places_the_core_asset_in_pool_custody() {
    let (mut svm, authority, buyer) = fixture();
    let (pool, collection) = initialize_inventory(&mut svm, &authority);
    let account = svm.get_account(&collection).unwrap();
    assert_eq!(account.owner, mpl_core::ID);
    let created = mpl_core::accounts::BaseCollectionV1::from_bytes(&account.data).unwrap();
    assert_eq!(created.name, "Luster Demo Edition");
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
