use super::{
    ecvrf::{configuration, hex, Order, KEY, PRICE},
    rpc::{ix, pda, Localnet},
    settlement::{buyback, buyback_ix, claim, claim_ix, payout},
    setup::*,
};
use anchor_lang::{
    error::ErrorCode, prelude::Pubkey,
    solana_program::bpf_loader_upgradeable::get_program_data_address,
};
use gacha::{
    accounts,
    events::*,
    instruction,
    machine::{Machine, Policy, Ticket},
    InventoryError,
};
use serde_json::json;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer;

const POLICY: Policy = Policy {
    weights: [80, 15, 4, 1],
    buyback_bps: 8500,
    timeout_slots: 256,
};
const BUYBACK: u64 = 8_500_000;
const TIER: u8 = 3;
const POSITION: u8 = 127;

fn set_price(pool: Pubkey, admin: Pubkey, price: u64) -> Instruction {
    ix(
        DRAW,
        accounts::ManageMachine { admin, pool },
        instruction::SetTicketPrice { price },
    )
}

fn remove(
    net: &Localnet,
    pool: Pubkey,
    position: u8,
    asset: Pubkey,
    rent_payer: Pubkey,
) -> Instruction {
    ix(
        DRAW,
        accounts::RemovePrize {
            payer: net.admin(),
            admin: net.admin(),
            pool,
            prize: prize(pool, TIER, position),
            rent_payer,
            core: core(asset),
            system_program: SYSTEM,
        },
        instruction::RemovePrize {},
    )
}

fn reject_purchase(net: &Localnet, order: &Order, code: u32) {
    net.reject(
        &net.admin,
        &[&net.buyer],
        &order.request,
        2,
        code,
        &order.watched(net),
    );
}

/// Management, inventory, purchase, buyback and withdrawal of a weighted machine.
pub fn run(net: &Localnet) {
    let currency = mint(net, spl_token_interface::ID, false);
    let machine = |id: u64| pda(DRAW, &[b"machine", &id.to_le_bytes()]);
    let pool = machine(42);
    let second = machine(43);
    let create = |id, authority| {
        ix(
            DRAW,
            accounts::CreateMachine {
                authority,
                payer: authority,
                pool: machine(id),
                program: DRAW,
                program_data: get_program_data_address(&DRAW),
                currency_mint: currency.mint(),
                system_program: SYSTEM,
            },
            instruction::CreateMachine {
                pool_id: id,
                admin: net.admin(),
                quote_signer: net.admin(),
                treasury: net.treasury,
                price: 5_000_000,
                policy: POLICY,
            },
        )
    };
    net.reject(
        &net.buyer,
        &[],
        &[create(42, net.buyer())],
        1,
        ErrorCode::ConstraintRaw.into(),
        &[pool],
    );
    for id in [42, 43] {
        net.send(&net.admin, &[], &[create(id, net.admin())])
            .draw_event::<PoolCreated>();
    }
    assert!(net.read::<Machine>(pool, "confirmed").paused);
    assert!(net.read::<Machine>(second, "confirmed").paused);
    net.send(
        &net.admin,
        &[],
        &[configuration(pool, net.admin(), KEY.public_key().0)],
    );
    reject_purchase(
        net,
        &Order::new(net, pool, Currency::Sol, &net.admin, PRICE),
        InventoryError::Paused.into(),
    );
    let invalid_weights = Policy {
        weights: [0, 15, 4, 1],
        ..POLICY
    };
    net.reject(
        &net.admin,
        &[],
        &[update_machine(net, pool, invalid_weights, false)],
        1,
        InventoryError::InvalidPolicy.into(),
        &[pool],
    );
    net.send(&net.admin, &[], &[update_machine(net, pool, POLICY, false)])
        .draw_event::<PoolUpdated>();
    reject_purchase(
        net,
        &Order::new(net, pool, Currency::Sol, &net.admin, PRICE),
        InventoryError::Empty.into(),
    );
    for (signer, price, code) in [
        (&net.buyer, 1, ErrorCode::ConstraintHasOne.into()),
        (&net.admin, 0, InventoryError::InvalidPolicy.into()),
    ] {
        let instruction = set_price(pool, signer.pubkey(), price);
        net.reject(signer, &[], &[instruction], 1, code, &[pool]);
    }
    let priced = net
        .send(&net.admin, &[], &[set_price(pool, net.admin(), PRICE)])
        .draw_event::<PriceChanged>();
    assert_eq!((priced.old_price, priced.ticket_price), (5_000_000, PRICE));
    currency.create_ata(net, pool);

    let asset = Keypair::new();
    let other = Keypair::new();
    net.send(
        &net.admin,
        &[&asset, &other],
        &[
            create_asset(net, &asset, pool),
            create_asset(net, &other, net.admin()),
        ],
    );
    let (asset, other) = (asset.pubkey(), other.pubkey());
    let registry = prize(pool, TIER, POSITION);
    let register = |asset| {
        ix(
            DRAW,
            accounts::RegisterPrize {
                payer: net.admin(),
                admin: net.admin(),
                pool,
                prize: registry,
                core: core(asset),
                system_program: SYSTEM,
            },
            instruction::RegisterPrize {
                tier: TIER,
                position: POSITION,
                declared_value: 10_000_000,
            },
        )
    };
    net.reject(
        &net.admin,
        &[],
        &[register(other)],
        1,
        InventoryError::UnsafeAsset.into(),
        &[pool, registry, other],
    );
    net.send(&net.admin, &[], &[register(asset)])
        .draw_event::<PrizeRegistered>();
    assert_eq!(net.owner(asset, "confirmed"), pool);
    net.reject(
        &net.admin,
        &[],
        &[remove(net, pool, POSITION, other, net.admin())],
        1,
        InventoryError::InvalidPrize.into(),
        &[pool, registry, asset, other],
    );
    net.send(
        &net.admin,
        &[],
        &[remove(net, pool, POSITION, asset, net.admin())],
    )
    .draw_event::<PrizeRemoved>();
    assert_eq!(net.owner(asset, "confirmed"), net.admin());
    assert!(net.accounts(&[registry], "confirmed")[0].is_none());
    net.send(&net.admin, &[], &[register(asset)])
        .draw_event::<PrizeRegistered>();

    let stale = Order::new(net, pool, Currency::Sol, &net.admin, PRICE);
    net.send(&net.admin, &[], &[set_price(pool, net.admin(), PRICE)])
        .draw_event::<PriceChanged>();
    reject_purchase(net, &stale, payments::DrawError::WrongRequest.into());

    let competitor = Order::new(net, pool, Currency::Sol, &net.admin, PRICE);
    let order = Order::new(net, pool, currency, &net.admin, PRICE);
    net.reject(
        &net.admin,
        &[&net.buyer],
        &order.request[1..],
        1,
        payments::DrawError::MissingQuoteSignature.into(),
        &order.watched(net),
    );
    let mut premature = order.request.clone();
    premature.push(order.refund_ix());
    net.reject(
        &net.admin,
        &[&net.buyer],
        &premature,
        3,
        InventoryError::InvalidState.into(),
        &order.watched(net),
    );
    // The admission slot has no hash while its own transactions run, whatever the proof is.
    let selected = (asset, Some(registry), Some(net.admin()));
    // The buyer pays for both instructions. A second signer would exceed the transaction size limit.
    let mut settle = competitor.deliver_ix(net, KEY.prove(&[0; 32]).0, selected);
    settle.accounts[0].pubkey = net.buyer();
    let mut same_slot = competitor.request.clone();
    same_slot.push(settle);
    net.reject(
        &net.buyer,
        &[],
        &same_slot,
        3,
        InventoryError::EntropyUnavailable.into(),
        &competitor.watched(net),
    );
    let purchase = net.send(&net.buyer, &[], &order.build(net));
    let ticket = order.admitted(net, &net.success(&purchase.signature, "finalized"));
    assert_eq!(ticket.deadline_slot, purchase.slot + POLICY.timeout_slots);

    reject_purchase(net, &competitor, InventoryError::DrawInProgress.into());
    for instruction in [
        set_price(pool, net.admin(), 1),
        remove(net, pool, POSITION, asset, net.admin()),
    ] {
        net.reject(
            &net.admin,
            &[],
            &[instruction],
            1,
            InventoryError::DrawInProgress.into(),
            &[pool, asset, registry, order.receipt],
        );
    }
    // A pause stops new purchases only. The admitted ticket still receives its prize.
    net.send(&net.admin, &[], &[update_machine(net, pool, POLICY, true)])
        .draw_event::<PoolUpdated>();
    let (proof, output) = order.proof_output(net, &ticket);
    assert_eq!(order.select(net, &ticket, &output), selected);
    let delivery = net.sdk(
        "ecvrf delivery",
        json!({"payer":net.admin().to_string(), "receipt":order.receipt.to_string(), "proof":hex(&proof.0)}),
        &[order.deliver_ix(net, proof.0, selected)],
    );
    let win = net.send(&net.admin, &[], &delivery);
    let win = net.success(&win.signature, "finalized");
    order.delivered(net, &win, asset, Some(registry), (proof, output));
    let won: Ticket = net.read(order.receipt, "finalized");
    assert_eq!(
        (won.tier, won.position, won.asset, won.buyback_amount),
        (TIER, POSITION, asset, BUYBACK)
    );
    assert_eq!(won.available_before[TIER as usize], 1 << POSITION);
    assert_eq!(net.read::<Machine>(pool, "finalized").remaining, [0; 4]);
    list_and_return_awarded_asset(net, asset);

    net.reject(
        &net.admin,
        &[],
        &[claim_ix(net, pool, order.receipt, currency, net.buyer())],
        1,
        InventoryError::InvalidPayment.into(),
        &order.watched(net),
    );
    net.send(&net.admin, &[], &[update_machine(net, pool, POLICY, false)])
        .draw_event::<PoolUpdated>();

    let offer = buyback_ix(net, order.receipt, currency, &won, 0, won.buyback_until);
    let watched = [
        pool,
        order.receipt,
        asset,
        prize(pool, TIER, 0),
        currency.ata(pool).unwrap(),
        currency.ata(net.buyer()).unwrap(),
    ];
    net.reject(
        &net.admin,
        &[&net.buyer],
        &offer[1..],
        1,
        payments::DrawError::MissingQuoteSignature.into(),
        &watched,
    );
    for (expires, code) in [
        (
            won.buyback_until - 1,
            payments::DrawError::QuoteMismatch.into(),
        ),
        (0, InventoryError::NoBuyback.into()),
    ] {
        let incompatible = buyback_ix(net, order.receipt, currency, &won, 0, expires);
        net.reject(
            &net.admin,
            &[&net.buyer],
            &[offer[0].clone(), incompatible[1].clone()],
            2,
            code,
            &watched,
        );
    }
    // The empty vault makes the token program return its InsufficientFunds code.
    net.reject(&net.admin, &[&net.buyer], &offer, 2, 1, &watched);
    currency.mint_to(net, pool, 10_000_000);
    let unclaimed = net.snapshot(&format!("/draws/{}", order.receipt), win.slot, |draw| {
        draw["status"] == "settled"
    });
    assert!(unclaimed["claim"].is_null());
    buyback(net, order.receipt, currency, unclaimed, 0, BUYBACK);
    // The price is still in escrow after the buyback. A paused machine pays it to the treasury.
    net.send(&net.admin, &[], &[update_machine(net, pool, POLICY, true)])
        .draw_event::<PoolUpdated>();
    claim(net, order.receipt, currency, &win, false);
    assert!(net.read::<Machine>(pool, "finalized").paused);
    net.send(&net.admin, &[], &[update_machine(net, pool, POLICY, false)])
        .draw_event::<PoolUpdated>();
    assert_eq!(
        net.read::<Machine>(pool, "finalized").total_value[TIER as usize],
        10_000_000
    );
    remove_bought_back_prize(net, pool, asset);

    withdraw_treasury(net, pool, currency);
    assert_eq!(net.read::<Machine>(second, "finalized").remaining, [0; 4]);
}

/// The buyer paid the rent of the new registry entry in the buyback and receives it when the entry closes.
fn remove_bought_back_prize(net: &Localnet, pool: Pubkey, asset: Pubkey) {
    let registry = prize(pool, TIER, 0);
    let rent = net.account(registry, "confirmed").lamports;
    net.reject(
        &net.admin,
        &[],
        &[remove(net, pool, 0, asset, net.admin())],
        1,
        ErrorCode::ConstraintHasOne.into(),
        &[pool, registry, asset, net.buyer()],
    );
    let instruction = remove(net, pool, 0, asset, net.buyer());
    let tx = net.send(&net.admin, &[], &[instruction]);
    tx.draw_event::<PrizeRemoved>();
    assert_eq!(tx.sol_delta(net.buyer()), rent as i64);
    assert_eq!(tx.sol_delta(registry), -(rent as i64));
    assert!(net.accounts(&[registry], "confirmed")[0].is_none());
    assert_eq!(net.owner(asset, "confirmed"), net.admin());
    tx.report(
        "bought back prize removed",
        json!({"registry":registry.to_string(),"buyer":net.buyer().to_string(),"returned_rent":rent}),
    );
}

fn withdraw_treasury(net: &Localnet, pool: Pubkey, currency: Currency) {
    let withdraw = |admin, recipient| {
        ix(
            DRAW,
            accounts::WithdrawTreasury {
                admin,
                pool,
                payout: payout(currency, pool, recipient),
            },
            instruction::WithdrawTreasury { amount: 100_000 },
        )
    };
    let watched = [
        pool,
        currency.ata(pool).unwrap(),
        currency.ata(net.treasury).unwrap(),
        currency.ata(net.buyer()).unwrap(),
    ];
    for (signer, recipient, code) in [
        (&net.buyer, net.treasury, ErrorCode::ConstraintHasOne.into()),
        (
            &net.admin,
            net.buyer(),
            InventoryError::InvalidPayment.into(),
        ),
    ] {
        let instruction = withdraw(signer.pubkey(), recipient);
        net.reject(signer, &[], &[instruction], 1, code, &watched);
    }
    let before = currency.balance(net, net.treasury, "confirmed");
    let vault = currency.balance(net, pool, "confirmed");
    let tx = net.send(&net.admin, &[], &[withdraw(net.admin(), net.treasury)]);
    let tx = net.success(&tx.signature, "finalized");
    assert_eq!(tx.draw_event::<TreasuryWithdrawn>().amount, 100_000);
    assert_eq!(
        currency.balance(net, net.treasury, "finalized"),
        before + 100_000
    );
    assert_eq!(currency.balance(net, pool, "finalized"), vault - 100_000);
    tx.report("weighted treasury withdrawal", json!({"recipient":net.treasury.to_string(),"amount":100_000,"treasury_before":before,"vault_before":vault}));
}

fn list_and_return_awarded_asset(net: &Localnet, asset: Pubkey) {
    let id = marketplace::ID;
    let market = pda(id, &[b"market"]);
    if net.accounts(&[market], "confirmed")[0].is_none() {
        let initialize = ix(
            id,
            marketplace::accounts::Initialize {
                authority: net.admin(),
                program: id,
                program_data: get_program_data_address(&id),
                market,
                system_program: SYSTEM,
            },
            marketplace::instruction::Initialize {
                policy: marketplace::Policy {
                    admin: net.admin(),
                    treasury: net.treasury,
                    fee_bps: 0,
                    paused: false,
                    payment_mints: vec![],
                },
            },
        );
        net.send(&net.admin, &[], &[initialize]);
    }
    let listing = pda(id, &[b"listing", asset.as_ref()]);
    let coin = || marketplace::accounts::Coin {
        asset,
        collection: None,
        core_program: CORE,
    };
    let list = ix(
        id,
        marketplace::accounts::List {
            seller: net.buyer(),
            market,
            coin: coin(),
            listing,
            currency: marketplace::accounts::Currency {
                mint: None,
                token_program: None,
            },
            system_program: SYSTEM,
        },
        marketplace::instruction::List {
            price: 10_000,
            min_proceeds: 9_000,
            expiry: 4_102_444_800,
        },
    );
    net.send(&net.buyer, &[], &[list]);
    assert_eq!(net.owner(asset, "confirmed"), listing);
    let delist = ix(
        id,
        marketplace::accounts::WithdrawListing {
            caller: net.buyer(),
            seller: net.buyer(),
            coin: coin(),
            listing,
            system_program: SYSTEM,
        },
        marketplace::instruction::Delist {},
    );
    net.send(&net.buyer, &[], &[delist]);
    assert_eq!(net.owner(asset, "confirmed"), net.buyer());
    assert!(net.accounts(&[listing], "confirmed")[0].is_none());
}
