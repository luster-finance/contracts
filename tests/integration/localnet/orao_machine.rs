use super::{
    orao::Oracle,
    rpc::{ix, pda, Localnet},
    settlement::{buyback, buyback_ix, claim, claim_ix, payment, payout},
    setup::*,
};
use anchor_lang::{
    prelude::Pubkey, solana_program::bpf_loader_upgradeable::get_program_data_address,
};
use inventory_draw::{
    accounts,
    events::*,
    instruction,
    machine::{Machine, Policy, Ticket, TicketState},
    InventoryError,
};
use serde_json::json;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer;

const POLICY: Policy = Policy {
    weights: [80, 15, 4, 1],
    buyback_bps: 8500,
    timeout_slots: 35,
};
const PRICE: u64 = 4_000_000;
const BUYBACK: u64 = 8_500_000;
const TIER: u8 = 3;
const POSITION: u8 = 127;

struct Order {
    receipt: Pubkey,
    randomness: Pubkey,
    seed: [u8; 32],
    currency: Currency,
    request: [Instruction; 2],
    refund: Instruction,
}

impl Order {
    fn new(net: &Localnet, oracle: &Oracle, pool: Pubkey, currency: Currency, amount: u64) -> Self {
        let id = request_id();
        let state: Machine = net.read(pool, "confirmed");
        let receipt = ticket(pool, net.buyer(), id);
        let commitment = digest(&[
            b"luster-machine/quote",
            pool.as_ref(),
            &id,
            &state.version.to_le_bytes(),
            state.currency_mint.as_ref(),
            &[state.decimals],
            &state.price.to_le_bytes(),
        ]);
        let seed = digest(&[
            b"luster-machine/request",
            receipt.as_ref(),
            &state.version.to_le_bytes(),
        ]);
        let randomness = oracle.randomness(&seed);
        if currency.program().is_some() {
            currency.create_ata(net, receipt);
        }
        let fields = quote(
            net,
            currency,
            amount,
            receipt,
            commitment[..16].try_into().unwrap(),
        );
        let quote = fields.encode();
        let request = [
            signed(&net.admin, &quote),
            ix(
                DRAW,
                accounts::RequestTicket {
                    buyer: net.buyer(),
                    pool,
                    receipt,
                    randomness,
                    network: oracle.network,
                    oracle_treasury: net.treasury,
                    vrf_program: orao_solana_vrf::ID,
                    instructions: INSTRUCTIONS,
                    system_program: SYSTEM,
                    payment_mint: currency.program().map(|_| currency.mint()),
                    buyer_token: currency.ata(net.buyer()),
                    escrow_token: currency.ata(receipt),
                    token_program: currency.program(),
                },
                instruction::RequestTicket {
                    request_id: id,
                    quote,
                },
            ),
        ];
        net.sdk("orao machine quote", json!({"pool":pool.to_string(),"buyer":net.buyer().to_string(),"mint":currency.mint().to_string(),
            "requestId":id,"amount":amount,"expiresAt":fields.expires_at}), &request[..1]);
        let refund = ix(
            DRAW,
            accounts::RefundTicket {
                pool,
                receipt,
                randomness,
            },
            instruction::RefundTicket {},
        );
        Self {
            receipt,
            randomness,
            seed,
            currency,
            request,
            refund,
        }
    }

    fn watched(&self, net: &Localnet, machine: Pubkey) -> Vec<Pubkey> {
        let mut keys = vec![
            machine,
            self.receipt,
            self.randomness,
            net.buyer(),
            net.treasury,
        ];
        keys.extend(
            [self.receipt, net.buyer(), net.treasury]
                .into_iter()
                .filter_map(|owner| self.currency.ata(owner)),
        );
        keys
    }

    fn reject_request(&self, net: &Localnet, machine: Pubkey, code: u32) {
        net.reject(
            &net.admin,
            &[&net.buyer],
            &self.request,
            2,
            code,
            &self.watched(net, machine),
        );
    }
}

pub struct PendingMachine {
    pool: Pubkey,
    second: Pubkey,
    asset: Pubkey,
    other: Pubkey,
    order: Order,
    competitor: Order,
    currency: Currency,
}

impl PendingMachine {
    pub fn accounts(&self) -> [Pubkey; 5] {
        [
            self.pool,
            self.order.receipt,
            self.order.randomness,
            prize(self.pool, TIER, POSITION),
            self.asset,
        ]
    }
}

pub fn prepare(net: &Localnet, oracle: &Oracle) -> PendingMachine {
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
    use anchor_lang::error::ErrorCode;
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
    net.reject(
        &net.admin,
        &[],
        &[update_machine(
            net,
            pool,
            Policy {
                weights: [0, 15, 4, 1],
                ..POLICY
            },
            false,
        )],
        1,
        InventoryError::InvalidPolicy.into(),
        &[pool],
    );
    net.send(&net.admin, &[], &[update_machine(net, pool, POLICY, false)])
        .draw_event::<PoolUpdated>();
    let set_price = |admin, price| {
        ix(
            DRAW,
            accounts::ManageMachine { admin, pool },
            instruction::SetTicketPrice { price },
        )
    };
    net.reject(
        &net.buyer,
        &[],
        &[set_price(net.buyer(), 1)],
        1,
        ErrorCode::ConstraintHasOne.into(),
        &[pool],
    );
    net.reject(
        &net.admin,
        &[],
        &[set_price(net.admin(), 0)],
        1,
        InventoryError::InvalidPolicy.into(),
        &[pool],
    );
    net.send(&net.admin, &[], &[set_price(net.admin(), PRICE)])
        .draw_event::<PriceChanged>();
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
        &[remove(net, pool, other)],
        1,
        InventoryError::InvalidPrize.into(),
        &[pool, registry, asset, other],
    );
    net.send(&net.admin, &[], &[remove(net, pool, asset)])
        .draw_event::<PrizeRemoved>();
    assert_eq!(net.owner(asset, "confirmed"), net.admin());
    net.send(&net.admin, &[], &[register(asset)])
        .draw_event::<PrizeRegistered>();

    let cheap = Order::new(net, oracle, pool, currency, 1);
    cheap.reject_request(net, pool, InventoryError::InvalidPayment.into());
    let stale = Order::new(net, oracle, pool, Currency::Sol, 15_000);
    net.send(&net.admin, &[], &[set_price(net.admin(), PRICE)])
        .draw_event::<PriceChanged>();
    stale.reject_request(net, pool, payments::DrawError::WrongRequest.into());
    let competitor = Order::new(net, oracle, pool, Currency::Sol, 15_000);
    let order = Order::new(net, oracle, pool, currency, PRICE);
    net.reject(
        &net.admin,
        &[&net.buyer],
        &order.request[1..],
        1,
        payments::DrawError::MissingQuoteSignature.into(),
        &order.watched(net, pool),
    );
    let mut premature = order.request.to_vec();
    premature.push(order.refund.clone());
    net.reject(
        &net.admin,
        &[&net.buyer],
        &premature,
        3,
        InventoryError::InvalidState.into(),
        &order.watched(net, pool),
    );
    let tx = net.send(&net.buyer, &[], &order.request);
    assert_eq!(currency.balance(net, order.receipt, "confirmed"), PRICE);
    let pending: Ticket = net.read(order.receipt, "confirmed");
    assert_eq!(
        (pending.amount, pending.deadline_slot),
        (PRICE, tx.slot + POLICY.timeout_slots)
    );
    let paid = net.success(&tx.signature, "finalized");
    paid.draw_event::<DrawRequested>();
    let row = net.snapshot(&format!("/draws/{}", order.receipt), paid.slot, |d| {
        d["status"] == "pending"
    });
    assert_eq!(row["signature"], paid.signature);
    assert_eq!(row["payment"], payment(currency, PRICE));
    paid.report("ORAO weighted SPL ticket",json!({"receipt":order.receipt.to_string(),"principal":PRICE,"deadline":pending.deadline_slot}));
    PendingMachine {
        pool,
        second,
        asset,
        other,
        order,
        competitor,
        currency,
    }
}

fn remove(net: &Localnet, pool: Pubkey, asset: Pubkey) -> Instruction {
    ix(
        DRAW,
        accounts::RemovePrize {
            payer: net.admin(),
            admin: net.admin(),
            pool,
            prize: prize(pool, TIER, POSITION),
            rent_payer: net.admin(),
            core: core(asset),
            system_program: SYSTEM,
        },
        instruction::RemovePrize {},
    )
}

pub fn settle(net: &Localnet, oracle: &Oracle, pending: PendingMachine) {
    let PendingMachine {
        pool,
        second,
        asset,
        other,
        order,
        competitor,
        currency,
    } = pending;
    let receipt = order.receipt;
    let registry = prize(pool, TIER, POSITION);
    competitor.reject_request(net, pool, InventoryError::DrawInProgress.into());
    for instruction in [
        ix(
            DRAW,
            accounts::ManageMachine {
                admin: net.admin(),
                pool,
            },
            instruction::SetTicketPrice { price: 1 },
        ),
        remove(net, pool, asset),
    ] {
        net.reject(
            &net.admin,
            &[],
            &[instruction],
            1,
            InventoryError::DrawInProgress.into(),
            &[pool, asset, registry, receipt],
        );
    }
    let fulfill = |asset| {
        ix(
            DRAW,
            accounts::FulfillTicket {
                payer: net.admin(),
                pool,
                receipt,
                buyer: net.buyer(),
                randomness: order.randomness,
                prize: registry,
                rent_payer: net.admin(),
                core: core(asset),
                system_program: SYSTEM,
            },
            instruction::FulfillTicket {},
        )
    };
    let mut watched = order.watched(net, pool);
    watched.extend([asset, other, registry]);
    let invalid = u32::from(InventoryError::InvalidState);
    net.reject(&net.admin, &[], &[fulfill(asset)], 1, invalid, &watched);
    net.send(&net.admin, &[], &[update_machine(net, pool, POLICY, true)])
        .draw_event::<PoolUpdated>();
    let callback = oracle.fulfill(net, order.seed, order.randomness);
    let callback = net.success(&callback.signature, "finalized");
    let ticket: Ticket = net.read(receipt, "finalized");
    net.wait_slot(ticket.deadline_slot);
    net.reject(
        &net.admin,
        &[],
        std::slice::from_ref(&order.refund),
        1,
        invalid,
        &watched,
    );
    net.reject(
        &net.admin,
        &[],
        &[fulfill(other)],
        1,
        InventoryError::InvalidPrize.into(),
        &watched,
    );
    let output = oracle.output(net, order.randomness, "finalized");
    assert_eq!(
        weighted_selection(&output, ticket.weights, ticket.available_before),
        (TIER, POSITION)
    );
    let tx = net.send(&net.admin, &[], &[fulfill(asset)]);
    let tx = net.success(&tx.signature, "finalized");
    let event = tx.draw_event::<DrawFulfilled>();
    assert_eq!(net.owner(asset, "finalized"), net.buyer());
    let won: Ticket = net.read(receipt, "finalized");
    assert_eq!(
        (won.tier, won.position, won.asset, won.buyback_amount),
        (TIER, POSITION, asset, BUYBACK)
    );
    assert_eq!(won.available_before[TIER as usize], 1 << 127);
    assert_eq!(event.available_before, won.available_before);
    assert_eq!(net.read::<Machine>(pool, "finalized").remaining, [0; 4]);
    assert!(net.accounts(&[registry], "finalized")[0].is_none());
    let view = net.snapshot(&format!("/draws/{receipt}"), tx.slot, |d| {
        d["status"] == "settled"
    });
    assert_eq!(view["asset"], asset.to_string());
    assert_eq!(view["buyer"], net.buyer().to_string());
    assert_eq!(view["signature"], tx.signature);
    assert_eq!(view["payment"], payment(currency, PRICE));
    list_and_return_awarded_asset(net, asset);
    tx.report("ORAO weighted delivery",json!({"receipt":receipt.to_string(),"asset":asset.to_string(),"owner":net.buyer().to_string(),
        "oracle_signature":callback.signature,"oracle_slot":callback.slot}));
    net.reject(&net.admin, &[], &[order.refund], 1, invalid, &watched);
    net.reject(
        &net.admin,
        &[],
        &[claim_ix(net, pool, receipt, currency, net.buyer())],
        1,
        InventoryError::InvalidPayment.into(),
        &watched,
    );
    let paid = claim(net, receipt, currency, &tx, false);
    net.send(&net.admin, &[], &[update_machine(net, pool, POLICY, false)])
        .draw_event::<PoolUpdated>();
    let empty = Order::new(net, oracle, pool, Currency::Sol, 15_000);
    empty.reject_request(net, pool, InventoryError::Empty.into());

    let offer = buyback_ix(net, receipt, currency, &won, 0, won.buyback_until);
    let buyback_watched = [
        pool,
        receipt,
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
        &buyback_watched,
    );
    for (expires, code) in [
        (
            won.buyback_until - 1,
            payments::DrawError::QuoteMismatch.into(),
        ),
        (0, InventoryError::NoBuyback.into()),
    ] {
        let incompatible = buyback_ix(net, receipt, currency, &won, 0, expires);
        net.reject(
            &net.admin,
            &[&net.buyer],
            &[offer[0].clone(), incompatible[1].clone()],
            2,
            code,
            &buyback_watched,
        );
    }
    net.reject(&net.admin, &[&net.buyer], &offer, 2, 1, &buyback_watched);
    currency.mint_to(net, pool, 10_000_000);
    buyback(net, receipt, currency, paid, 0, BUYBACK);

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
    let treasury_watched = [
        pool,
        currency.ata(pool).unwrap(),
        currency.ata(net.treasury).unwrap(),
        currency.ata(net.buyer()).unwrap(),
    ];
    net.reject(
        &net.buyer,
        &[],
        &[withdraw(net.buyer(), net.treasury)],
        1,
        anchor_lang::error::ErrorCode::ConstraintHasOne.into(),
        &treasury_watched,
    );
    net.reject(
        &net.admin,
        &[],
        &[withdraw(net.admin(), net.buyer())],
        1,
        InventoryError::InvalidPayment.into(),
        &treasury_watched,
    );
    let before = currency.balance(net, net.treasury, "confirmed");
    let vault = currency.balance(net, pool, "confirmed");
    let tx = net.send(&net.admin, &[], &[withdraw(net.admin(), net.treasury)]);
    let tx = net.success(&tx.signature, "finalized");
    tx.draw_event::<TreasuryWithdrawn>();
    assert_eq!(
        currency.balance(net, net.treasury, "finalized"),
        before + 100_000
    );
    assert_eq!(currency.balance(net, pool, "finalized"), vault - 100_000);
    tx.report("weighted treasury withdrawal",json!({"recipient":net.treasury.to_string(),"amount":100_000,"treasury_before":before,"vault_before":vault}));

    let token22 = mint(net, spl_token_2022_interface::ID, false);
    for currency in [Currency::Sol, token22] {
        let draw = Order::new(net, oracle, pool, currency, 15_000);
        let mut early = draw.request.to_vec();
        early.push(draw.refund.clone());
        net.reject(
            &net.buyer,
            &[],
            &early,
            3,
            invalid,
            &draw.watched(net, pool),
        );
        let requested = net.send(&net.buyer, &[], &draw.request);
        requested.draw_event::<DrawRequested>();
        let pending: Ticket = net.read(draw.receipt, "confirmed");
        assert_eq!(pending.deadline_slot, requested.slot + POLICY.timeout_slots);
        net.wait_slot(pending.deadline_slot);
        let refunded = net.send(&net.admin, &[], std::slice::from_ref(&draw.refund));
        let refunded = net.success(&refunded.signature, "finalized");
        refunded.draw_event::<DrawRefunded>();
        assert_eq!(net.read::<Machine>(pool, "finalized").pending, None);
        assert!(net.read::<Ticket>(draw.receipt, "finalized").state == TicketState::Refunded);
        claim(net, draw.receipt, currency, &refunded, true);
        let redemption = net.snapshot(&format!("/refunds/{}", draw.receipt), refunded.slot, |_| {
            true
        });
        assert_eq!(redemption["buyer"], net.buyer().to_string());
        assert_eq!(redemption["payment"], payment(currency, 15_000));
        net.reject(
            &net.admin,
            &[],
            std::slice::from_ref(&draw.refund),
            1,
            invalid,
            &draw.watched(net, pool),
        );
    }
    assert_eq!(
        net.read::<Machine>(pool, "finalized").total_value[TIER as usize],
        10_000_000
    );
    assert_eq!(net.read::<Machine>(second, "finalized").remaining, [0; 4]);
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
