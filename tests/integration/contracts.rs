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
        (inventory_draw::ID, "inventory_draw"),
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
    let pool = pda(inventory_draw::ID, &[b"pool"]);
    let collection = pda(inventory_draw::ID, &[b"collection"]);
    let initialize = ix(
        inventory_draw::ID,
        inventory_draw::accounts::Initialize {
            admin: authority.pubkey(),
            pool,
            collection,
            program: inventory_draw::ID,
            program_data: get_program_data_address(&inventory_draw::ID),
            core_program: mpl_core::ID,
            system_program: system_program::ID,
        },
        inventory_draw::instruction::Initialize {},
    );
    submit(svm, authority, initialize).unwrap();
    (pool, collection)
}

#[test]
fn inventory_seed_requires_admin_and_places_the_core_asset_in_pool_custody() {
    let (mut svm, authority, buyer) = fixture();
    let (pool, collection) = initialize_inventory(&mut svm, &authority);
    let asset = pda(inventory_draw::ID, &[b"coin", &[1]]);
    let seed = |admin| {
        ix(
            inventory_draw::ID,
            inventory_draw::accounts::Seed {
                admin,
                pool,
                asset,
                collection,
                core_program: mpl_core::ID,
                system_program: system_program::ID,
            },
            inventory_draw::instruction::Seed {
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
    let state = inventory_draw::Pool::try_deserialize(&mut account.data.as_slice()).unwrap();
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
    use inventory_draw::magic::MagicResult;
    let (mut svm, authority, buyer) = fixture();
    let receipt = Pubkey::new_unique();
    let result = pda(inventory_draw::ID, &[b"magic-result", receipt.as_ref()]);
    let mut pending = svm.get_account(&authority.pubkey()).unwrap();
    pending.owner = inventory_draw::ID;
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
        inventory_draw::ID,
        inventory_draw::accounts::RecordMagic {
            vrf_program_identity: buyer.pubkey(),
            randomness: result,
        },
        inventory_draw::instruction::RecordMagic {
            output: [1; 32],
            seed: [3; 32],
        },
    );
    rejected(submit(&mut svm, &buyer, callback), 2012);
    assert_eq!(svm.get_account(&result).unwrap(), pending);
}
