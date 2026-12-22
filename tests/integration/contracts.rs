use anchor_lang::solana_program::bpf_loader_upgradeable::{
    get_program_data_address, UpgradeableLoaderState,
};
use anchor_lang::{prelude::Pubkey, AccountDeserialize, InstructionData, ToAccountMetas};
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

#[test]
fn payments_only_authority_initializes_and_admin_rotates_config() {
    let (mut svm, authority, buyer) = fixture();
    let config = pda(payments::ID, &[b"paid-config"]);
    let initialize = |admin| {
        ix(
            payments::ID,
            payments::accounts::InitializePaid {
                admin,
                config,
                program: payments::ID,
                program_data: get_program_data_address(&payments::ID),
                system_program: system_program::ID,
            },
            payments::instruction::InitializePaid {
                quote_signer: authority.pubkey(),
                treasury: authority.pubkey(),
            },
        )
    };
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

#[test]
fn fixed_cutover_preserves_inventory_and_funded_ticket_refunds() {
    use anchor_lang::{AccountSerialize, Space};
    use gacha::{
        accounts, instruction,
        machine::{Ticket, TicketState},
        magic::MagicResult,
        InventoryError, Pool,
    };
    use orao_solana_vrf::{CONFIG_ACCOUNT_SEED, ID as ORAO, RANDOMNESS_ACCOUNT_SEED};
    use solana_sha256_hasher::hashv;

    let vrf = "Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz"
        .parse()
        .unwrap();
    let mut svm = LiteSVM::new().with_sigverify(true);
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    for (id, name) in [(gacha::ID, "gacha"), (vrf, "test_vrf_callback")] {
        svm.add_program_from_file(id, root.join(format!("target/deploy/{name}.so")))
            .unwrap();
    }
    let admin = Keypair::new();
    let buyer = Keypair::new();
    for wallet in [&admin, &buyer] {
        svm.airdrop(&wallet.pubkey(), 100_000_000).unwrap();
    }
    let pool = pda(gacha::ID, &[b"pool"]);
    let nonce = [7; 16];
    let (receipt, bump) = Pubkey::find_program_address(
        &[b"ticket", pool.as_ref(), buyer.pubkey().as_ref(), &nonce],
        &gacha::ID,
    );
    let randomness = pda(gacha::ID, &[b"magic-result", receipt.as_ref()]);
    let mut state = svm.get_account(&admin.pubkey()).unwrap();
    state.owner = gacha::ID;
    state.lamports = 30_000_000;
    state.data = vec![0; 8 + Pool::INIT_SPACE];
    let root = [9; 32];
    let available = 7;
    Pool {
        admin: admin.pubkey(),
        seeded: gacha::SIZE,
        settled: 0,
        root,
        available,
        queue: vec![receipt],
    }
    .try_serialize(&mut state.data.as_mut_slice())
    .unwrap();
    let original_pool_data = state.data.clone();
    svm.set_account(pool, state.clone()).unwrap();

    let principal = 120_000;
    let deadline = 100;
    state.data = vec![0; 8 + Ticket::INIT_SPACE];
    let ticket_rent = svm.minimum_balance_for_rent_exemption(state.data.len());
    state.lamports = ticket_rent + principal;
    Ticket {
        pool,
        buyer: buyer.pubkey(),
        request_id: nonce,
        bump,
        odds_version: 0,
        seed: [3; 32],
        randomness,
        deadline_slot: deadline,
        payment_mint: payments::NATIVE_MINT,
        amount: principal,
        treasury: admin.pubkey(),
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
    }
    .try_serialize(&mut state.data.as_mut_slice())
    .unwrap();
    svm.set_account(receipt, state.clone()).unwrap();
    state.data = vec![0; 8 + MagicResult::INIT_SPACE];
    state.lamports = svm.minimum_balance_for_rent_exemption(state.data.len());
    MagicResult {
        receipt,
        queue: Pubkey::new_unique(),
        seed: [3; 32],
        root,
        deadline_slot: deadline,
        accepted_slot: None,
        selection_inventory: None,
        output: [0; 32],
    }
    .try_serialize(&mut state.data.as_mut_slice())
    .unwrap();
    svm.set_account(randomness, state.clone()).unwrap();
    let queue = Pubkey::new_unique();
    state.owner = vrf;
    svm.set_account(queue, state.clone()).unwrap();
    let config = pda(payments::ID, &[b"paid-config"]);
    state.owner = payments::ID;
    state.data = Vec::new();
    payments::PaidConfig {
        admin: admin.pubkey(),
        quote_signer: admin.pubkey(),
        treasury: admin.pubkey(),
    }
    .try_serialize(&mut state.data)
    .unwrap();
    svm.set_account(config, state).unwrap();

    let close = |signer| {
        ix(
            gacha::ID,
            accounts::CloseFixedOracleRequests {
                admin: signer,
                pool,
                system_program: system_program::ID,
            },
            instruction::CloseFixedOracleRequests {},
        )
    };
    let open = svm.get_account(&pool).unwrap();
    rejected(
        submit(&mut svm, &buyer, close(buyer.pubkey())),
        anchor_lang::error::ErrorCode::ConstraintHasOne.into(),
    );
    assert_eq!(svm.get_account(&pool).unwrap(), open);
    submit(&mut svm, &admin, close(admin.pubkey())).unwrap();
    let closed = svm.get_account(&pool).unwrap();
    assert_eq!(&closed.data[..original_pool_data.len()], original_pool_data);
    svm.expire_blockhash();
    submit(&mut svm, &admin, close(admin.pubkey())).unwrap();
    assert_eq!(svm.get_account(&pool).unwrap(), closed);

    let new_nonce = [8; 16];
    let new_receipt = pda(
        gacha::ID,
        &[b"request", buyer.pubkey().as_ref(), &new_nonce],
    );
    let seed = hashv(&[b"luster-inventory/request", &root, new_receipt.as_ref()]).to_bytes();
    let new_randomness = pda(ORAO, &[RANDOMNESS_ACCOUNT_SEED, &seed]);
    let orao = |quote: Option<Vec<u8>>| {
        ix(
            gacha::ID,
            accounts::Request {
                buyer: buyer.pubkey(),
                pool,
                receipt: new_receipt,
                randomness: new_randomness,
                network: pda(ORAO, &[CONFIG_ACCOUNT_SEED]),
                oracle_treasury: admin.pubkey(),
                vrf_program: ORAO,
                instructions: solana_sdk_ids::sysvar::instructions::ID,
                system_program: system_program::ID,
                config: quote.as_ref().map(|_| config),
                payment_treasury: quote.as_ref().map(|_| admin.pubkey()),
                payment_mint: None,
                buyer_token: None,
                treasury_token: None,
                token_program: None,
            },
            instruction::Request {
                request_id: new_nonce,
                quote,
            },
        )
    };
    let magic_receipt = pda(
        gacha::ID,
        &[
            b"ticket",
            pool.as_ref(),
            buyer.pubkey().as_ref(),
            &new_nonce,
        ],
    );
    let magic_randomness = pda(gacha::ID, &[b"magic-result", magic_receipt.as_ref()]);
    let magic = ix(
        gacha::ID,
        accounts::RequestMagic {
            buyer: buyer.pubkey(),
            receipt: magic_receipt,
            randomness: magic_randomness,
            oracle_queue: queue,
            instructions: solana_sdk_ids::sysvar::instructions::ID,
            inventory: Some(pool),
            config: Some(config),
            machine: None,
            payment_mint: None,
            buyer_token: None,
            escrow_token: None,
            token_program: None,
            previous_result: Some(randomness),
            program_identity: pda(gacha::ID, &[b"identity"]),
            vrf_program: vrf,
            slot_hashes: solana_sdk_ids::sysvar::slot_hashes::ID,
            system_program: system_program::ID,
        },
        instruction::RequestMagic {
            pool_key: pool,
            request_id: new_nonce,
            quote: vec![],
        },
    );
    // The empty quotes would fail payment validation, so Paused shows admission stops before it.
    // The queue still holds an unresolved head throughout.
    let treasury = svm.get_account(&admin.pubkey()).unwrap();
    for request in [orao(None), orao(Some(vec![])), magic] {
        rejected(
            submit(&mut svm, &buyer, request),
            InventoryError::Paused.into(),
        );
        for created in [new_receipt, new_randomness, magic_receipt, magic_randomness] {
            assert!(svm.get_account(&created).is_none());
        }
        assert_eq!(svm.get_account(&pool).unwrap(), closed);
        assert_eq!(svm.get_account(&admin.pubkey()).unwrap(), treasury);
    }

    svm.warp_to_slot(deadline);
    let refund = ix(
        gacha::ID,
        accounts::RefundMagic {
            receipt,
            randomness,
            inventory: Some(pool),
            machine: None,
        },
        instruction::RefundMagic {},
    );
    submit(&mut svm, &admin, refund).unwrap();
    let claim = ix(
        gacha::ID,
        accounts::ClaimPayment {
            pool,
            receipt,
            buyer: buyer.pubkey(),
            recipient: buyer.pubkey(),
            payment_mint: None,
            escrow_token: None,
            recipient_token: None,
            token_program: None,
        },
        instruction::ClaimPayment {},
    );
    let buyer_balance = svm.get_balance(&buyer.pubkey()).unwrap();
    submit(&mut svm, &admin, claim).unwrap();
    assert_eq!(
        svm.get_balance(&buyer.pubkey()).unwrap(),
        buyer_balance + principal
    );
    let ticket = svm.get_account(&receipt).unwrap();
    let decoded = Ticket::try_deserialize(&mut ticket.data.as_slice()).unwrap();
    assert!(decoded.state == TicketState::Refunded && decoded.claimed);
    assert_eq!(ticket.lamports, ticket_rent);
    let after = svm.get_account(&pool).unwrap();
    let inventory = Pool::try_deserialize(&mut after.data.as_slice()).unwrap();
    assert_eq!(
        (inventory.root, inventory.available, inventory.settled),
        (root, available, 0)
    );
    assert!(inventory.queue.is_empty());
}

#[test]
fn inventory_seed_requires_admin_and_places_the_core_asset_in_pool_custody() {
    let (mut svm, authority, buyer) = fixture();
    let (pool, collection) = initialize_inventory(&mut svm, &authority);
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

#[test]
fn signed_wallet_cannot_record_a_magicblock_result() {
    use anchor_lang::{AccountSerialize, Space};
    use gacha::magic::MagicResult;
    let (mut svm, authority, buyer) = fixture();
    let receipt = Pubkey::new_unique();
    let result = pda(gacha::ID, &[b"magic-result", receipt.as_ref()]);
    let mut pending = svm.get_account(&authority.pubkey()).unwrap();
    pending.owner = gacha::ID;
    pending.lamports = 10_000_000;
    pending.data = vec![0; 8 + MagicResult::INIT_SPACE];
    MagicResult {
        receipt,
        queue: Pubkey::new_unique(),
        seed: [3; 32],
        root: [0; 32],
        deadline_slot: 1000,
        accepted_slot: None,
        selection_inventory: None,
        output: [0; 32],
    }
    .try_serialize(&mut pending.data.as_mut_slice())
    .unwrap();
    svm.set_account(result, pending.clone()).unwrap();
    let callback = ix(
        gacha::ID,
        gacha::accounts::RecordMagic {
            vrf_program_identity: buyer.pubkey(),
            randomness: result,
        },
        gacha::instruction::RecordMagic {
            output: [1; 32],
            seed: [3; 32],
        },
    );
    rejected(submit(&mut svm, &buyer, callback), 2012);
    assert_eq!(svm.get_account(&result).unwrap(), pending);
}

#[test]
fn magic_deadline_controls_refund_and_preserves_an_accepted_win() {
    use anchor_lang::AccountSerialize;
    use gacha::{
        accounts, instruction,
        machine::{Ticket, TicketState},
        magic::MagicResult,
        InventoryError, Pool,
    };
    use solana_instruction::AccountMeta;

    let vrf = "Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz"
        .parse()
        .unwrap();
    let deadline = 100;
    let principal = 120_000;
    for (slot, closed) in [
        (deadline - 1, false),
        (deadline - 1, true),
        (deadline, false),
        (deadline, true),
        (deadline + 1, false),
    ] {
        let (mut svm, payer, buyer) = fixture();
        let (pool, collection) = initialize_inventory(&mut svm, &payer);
        svm.add_program_from_file(
            vrf,
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/deploy/test_vrf_callback.so"),
        )
        .unwrap();
        let asset = pda(gacha::ID, &[b"coin", &[1]]);
        submit(
            &mut svm,
            &payer,
            ix(
                gacha::ID,
                accounts::Seed {
                    admin: payer.pubkey(),
                    pool,
                    asset,
                    collection,
                    core_program: mpl_core::ID,
                    system_program: system_program::ID,
                },
                instruction::Seed {
                    serial: 1,
                    name: "Coin 1".into(),
                    metadata_hash: [1; 32],
                },
            ),
        )
        .unwrap();
        let request_id = [1; 16];
        let (receipt, bump) = Pubkey::find_program_address(
            &[
                b"ticket",
                pool.as_ref(),
                buyer.pubkey().as_ref(),
                &request_id,
            ],
            &gacha::ID,
        );
        let result = pda(gacha::ID, &[b"magic-result", receipt.as_ref()]);
        let mut pool_account = svm.get_account(&pool).unwrap();
        let mut inventory = Pool::try_deserialize(&mut pool_account.data.as_slice()).unwrap();
        inventory.available = 1;
        inventory.queue = vec![receipt];
        inventory
            .try_serialize(&mut pool_account.data.as_mut_slice())
            .unwrap();
        svm.set_account(pool, pool_account).unwrap();

        // Model one funded, unanswered purchase. Admission and the official oracle run in localnet.
        let treasury = Keypair::new().pubkey();
        svm.airdrop(&treasury, 10_000_000).unwrap();
        let seed = [3; 32];
        let mut ticket_data = Vec::new();
        Ticket {
            pool,
            buyer: buyer.pubkey(),
            request_id,
            bump,
            odds_version: 0,
            seed,
            randomness: result,
            deadline_slot: deadline,
            payment_mint: "So11111111111111111111111111111111111111112"
                .parse()
                .unwrap(),
            amount: principal,
            treasury,
            claimed: false,
            state: TicketState::Pending,
            asset: Pubkey::default(),
            tier: 0,
            position: 0,
            declared_value: 0,
            buyback_amount: 0,
            buyback_until: 0,
            available_before: [1, 0, 0, 0],
            weights: [0; 4],
        }
        .try_serialize(&mut ticket_data)
        .unwrap();
        // Option fields in the result grow on delivery, exactly as in a live purchase.
        let mut result_data = vec![0; 8 + <MagicResult as anchor_lang::Space>::INIT_SPACE];
        MagicResult {
            receipt,
            queue: Pubkey::new_unique(),
            seed,
            root: inventory.root,
            deadline_slot: deadline,
            accepted_slot: None,
            selection_inventory: None,
            output: [0; 32],
        }
        .try_serialize(&mut result_data.as_mut_slice())
        .unwrap();
        let rent = svm.minimum_balance_for_rent_exemption(ticket_data.len());
        for (key, data, extra) in [(receipt, ticket_data, principal), (result, result_data, 0)] {
            let mut account = svm.get_account(&buyer.pubkey()).unwrap();
            account.owner = gacha::ID;
            account.lamports = svm.minimum_balance_for_rent_exemption(data.len()) + extra;
            account.data = data;
            svm.set_account(key, account).unwrap();
        }
        if closed {
            let close = ix(
                gacha::ID,
                accounts::CloseFixedOracleRequests {
                    admin: payer.pubkey(),
                    pool,
                    system_program: system_program::ID,
                },
                instruction::CloseFixedOracleRequests {},
            );
            submit(&mut svm, &payer, close).unwrap();
        }
        let refund = ix(
            gacha::ID,
            accounts::RefundMagic {
                receipt,
                randomness: result,
                inventory: Some(pool),
                machine: None,
            },
            instruction::RefundMagic {},
        );
        let deliver = ix(
            gacha::ID,
            accounts::SettleMagic {
                payer: payer.pubkey(),
                pool,
                receipt,
                randomness: result,
                buyer: buyer.pubkey(),
                asset,
                core_program: mpl_core::ID,
                collection,
                system_program: system_program::ID,
            },
            instruction::SettleMagic {},
        );
        let invalid = u32::from(InventoryError::InvalidState);
        let watched = [pool, receipt, result, asset, buyer.pubkey(), treasury];
        let snapshot = |svm: &LiteSVM| watched.map(|key| svm.get_account(&key).unwrap());
        svm.warp_to_slot(deadline - 1);
        let pending = snapshot(&svm);
        rejected(submit(&mut svm, &payer, refund.clone()), invalid);
        rejected(submit(&mut svm, &payer, deliver.clone()), invalid);
        assert_eq!(snapshot(&svm), pending);

        svm.warp_to_slot(slot);
        let callback = Instruction {
            program_id: vrf,
            accounts: vec![
                AccountMeta::new_readonly(pda(vrf, &[b"identity", gacha::ID.as_ref()]), false),
                AccountMeta::new(result, false),
                AccountMeta::new_readonly(gacha::ID, false),
            ],
            data: instruction::RecordMagic {
                output: [7; 32],
                seed,
            }
            .data(),
        };
        submit(&mut svm, &payer, callback.clone()).unwrap();
        let accepted = slot < deadline;
        let result_account = svm.get_account(&result).unwrap();
        let observed = MagicResult::try_deserialize(&mut result_account.data.as_slice()).unwrap();
        assert_eq!(
            observed.accepted_slot,
            accepted.then_some(slot),
            "callback at slot {slot}"
        );
        assert_eq!(observed.output, if accepted { [7; 32] } else { [0; 32] });

        let recipient = if accepted {
            svm.warp_to_slot(deadline + 1);
            svm.expire_blockhash();
            let before = snapshot(&svm);
            rejected(submit(&mut svm, &payer, refund.clone()), invalid);
            assert_eq!(snapshot(&svm), before);
            submit(&mut svm, &payer, deliver).unwrap();
            treasury
        } else {
            svm.expire_blockhash();
            let before = snapshot(&svm);
            rejected(submit(&mut svm, &payer, deliver), invalid);
            assert_eq!(snapshot(&svm), before);
            submit(&mut svm, &payer, refund).unwrap();
            assert_eq!(svm.get_account(&asset).unwrap(), pending[3]);
            buyer.pubkey()
        };
        let pool_account = svm.get_account(&pool).unwrap();
        let after = Pool::try_deserialize(&mut pool_account.data.as_slice()).unwrap();
        let asset_account = svm.get_account(&asset).unwrap();
        assert_eq!(
            mpl_core::accounts::BaseAssetV1::from_bytes(&asset_account.data)
                .unwrap()
                .owner,
            if accepted { buyer.pubkey() } else { pool },
        );
        assert_eq!(after.available, u128::from(!accepted));
        assert_eq!(after.queue.len(), usize::from(accepted));
        assert_eq!(after.settled, u8::from(accepted));

        let claim = ix(
            gacha::ID,
            accounts::ClaimPayment {
                pool,
                receipt,
                buyer: buyer.pubkey(),
                recipient,
                payment_mint: None,
                escrow_token: None,
                recipient_token: None,
                token_program: None,
            },
            instruction::ClaimPayment {},
        );
        let before = svm.get_balance(&recipient).unwrap();
        submit(&mut svm, &payer, claim.clone()).unwrap();
        assert_eq!(svm.get_balance(&recipient).unwrap(), before + principal);
        assert_eq!(svm.get_balance(&receipt).unwrap(), rent);
        let terminal = snapshot(&svm);
        svm.expire_blockhash();
        rejected(submit(&mut svm, &payer, claim), invalid);
        // The oracle still gets an acknowledgement at a late slot, without changing the drawn ticket.
        submit(&mut svm, &payer, callback).unwrap();
        assert_eq!(snapshot(&svm), terminal);
        println!("LiteSVM deadline={deadline} callback_slot={slot} closed={closed} accepted={accepted} principal={principal}");
    }
}
