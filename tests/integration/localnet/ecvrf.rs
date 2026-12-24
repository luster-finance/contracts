use super::{
    rpc::{eventually, integer, ix, pda, Localnet, Tx},
    settlement::{buyback, claim, claim_ix, payment},
    setup::*,
};
use anchor_lang::{prelude::Pubkey, AccountDeserialize, InstructionData};
use gacha::{
    accounts,
    ecvrf::EcvrfRecord,
    instruction,
    machine::{Machine, Prize, Ticket, TicketState},
    InventoryError, Pool,
};
use mpl_core::{
    accounts::BaseAssetV1,
    instructions::{
        CreateCollectionV2, CreateCollectionV2InstructionArgs, CreateV2, CreateV2InstructionArgs,
        UpdateCollectionV1, UpdateCollectionV1InstructionArgs,
    },
    types::{DataState, UpdateAuthority},
};
use serde_json::{json, Value};
use solana_ecvrf::{Proof, SecretKey};
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_sdk_ids::sysvar;
use solana_signer::Signer;
use solana_system_interface::instruction::transfer;

pub const PRICE: u64 = 120_000;
const DEPLOYMENT: [u8; 32] = [97; 32];
pub const KEY: SecretKey = SecretKey([79; 32]);

mod invalid_points {
    include!("../../fixtures/ecvrf-invalid-points.rs");
}

pub fn configuration(pool: Pubkey, admin: Pubkey, public_key: [u8; 32]) -> Instruction {
    let fixed = pool == self::pool();
    ix(
        DRAW,
        accounts::ConfigureEcvrf {
            admin,
            ecvrf_config: pda(DRAW, &[b"ecvrf-config", pool.as_ref()]),
            pool,
            inventory: fixed.then_some(pool),
            machine: (!fixed).then_some(pool),
            system_program: SYSTEM,
        },
        instruction::ConfigureEcvrf {
            deployment: DEPLOYMENT,
            public_key,
        },
    )
}

pub struct Order {
    pool: Pubkey,
    pub receipt: Pubkey,
    pub record: Pubkey,
    currency: Currency,
    nonce: [u8; 16],
    quote: Quote,
    pub request: Vec<Instruction>,
}

impl Order {
    pub fn new(
        net: &Localnet,
        pool_key: Pubkey,
        currency: Currency,
        signer: &Keypair,
        price: u64,
    ) -> Self {
        let fixed = pool_key == pool();
        let nonce = request_id();
        let buyer = net.buyer();
        let receipt = ticket(pool_key, buyer, nonce);
        let record = ecvrf_record(receipt);
        if currency.program().is_some() {
            currency.create_ata(net, receipt);
        }
        let (root, odds_version, masks, weights, timeout, pool_mint, pool_price) = if fixed {
            let p: Pool = net.read(pool_key, "confirmed");
            (
                p.root,
                0,
                [p.available, 0, 0, 0],
                [1, 0, 0, 0],
                96,
                Pubkey::default(),
                0,
            )
        } else {
            let p: Machine = net.read(pool_key, "confirmed");
            (
                [0; 32],
                p.version,
                p.available,
                p.policy.weights,
                p.policy.timeout_slots,
                p.currency_mint,
                p.price,
            )
        };
        let snapshot = digest(&[
            b"luster/gacha/ecvrf/snapshot/1",
            &[u8::from(!fixed)],
            &root,
            &odds_version.to_le_bytes(),
            &masks.map(u128::to_le_bytes).concat(),
            &weights.map(u32::to_le_bytes).concat(),
        ]);
        let binding = digest(&[
            b"luster/gacha/ecvrf/quote/1",
            DRAW.as_ref(),
            &DEPLOYMENT,
            pool_key.as_ref(),
            receipt.as_ref(),
            buyer.as_ref(),
            &nonce,
            &KEY.public_key().0,
            &snapshot,
            net.treasury.as_ref(),
            &timeout.to_le_bytes(),
            pool_mint.as_ref(),
            &pool_price.to_le_bytes(),
        ]);
        let quote = quote(
            net,
            currency,
            price,
            receipt,
            binding[..16].try_into().unwrap(),
        );
        let bytes = quote.encode();
        let request = vec![
            signed(signer, &bytes),
            ix(
                DRAW,
                accounts::RequestEcvrf {
                    buyer,
                    receipt,
                    record,
                    ecvrf_config: pda(DRAW, &[b"ecvrf-config", pool_key.as_ref()]),
                    instructions: INSTRUCTIONS,
                    inventory: fixed.then_some(pool_key),
                    config: fixed.then_some(config()),
                    machine: (!fixed).then_some(pool_key),
                    payment_mint: currency.program().map(|_| currency.mint()),
                    buyer_token: currency.ata(buyer),
                    escrow_token: currency.ata(receipt),
                    token_program: currency.program(),
                    system_program: SYSTEM,
                },
                instruction::RequestEcvrf {
                    pool_key,
                    request_id: nonce,
                    quote: bytes,
                },
            ),
        ];
        Self {
            pool: pool_key,
            receipt,
            record,
            currency,
            nonce,
            quote,
            request,
        }
    }

    /// The same purchase carrying `quote`, signed by the configured key.
    fn requote(&self, net: &Localnet, quote: Quote) -> Vec<Instruction> {
        let bytes = quote.encode();
        let mut request = vec![signed(&net.admin, &bytes), self.request[1].clone()];
        request[1].data = instruction::RequestEcvrf {
            pool_key: self.pool,
            request_id: self.nonce,
            quote: bytes,
        }
        .data();
        request
    }

    pub fn watched(&self, net: &Localnet) -> Vec<Pubkey> {
        let mut addresses = vec![
            net.buyer(),
            net.treasury,
            self.pool,
            self.receipt,
            self.record,
        ];
        addresses.extend(
            [net.buyer(), net.treasury, self.receipt]
                .into_iter()
                .filter_map(|owner| self.currency.ata(owner)),
        );
        addresses
    }

    pub fn build(&self, net: &Localnet) -> Vec<Instruction> {
        net.sdk("ecvrf purchase", json!({
            "pool":self.pool.to_string(), "buyer":net.buyer().to_string(),
            "mint":self.currency.mint().to_string(), "tokenProgram":self.currency.program().map(|p|p.to_string()),
            "requestId":self.nonce, "amount":PRICE, "expiresAt":self.quote.expires_at,
        }), &self.request)
    }

    pub fn admitted(&self, net: &Localnet, tx: &Tx) -> Ticket {
        let ticket: Ticket = net.read(self.receipt, "finalized");
        let record: EcvrfRecord = net.read(self.record, "finalized");
        assert!(ticket.state == TicketState::Pending);
        assert_eq!(ticket.amount, PRICE);
        assert_eq!(ticket.payment_mint, self.currency.mint());
        assert_eq!(ticket.randomness, self.record);
        assert_eq!(record.public_key, KEY.public_key().0);
        assert_eq!(record.accepted_slot, tx.slot);
        assert_eq!(ticket.deadline_slot, tx.slot + record.timeout);
        assert!(record.settlement.is_none());
        let ticket_rent = net.rent(net.account(self.receipt, "finalized").data.len());
        let record_rent = net.rent(net.account(self.record, "finalized").data.len());
        let principal = if self.currency.program().is_none() {
            PRICE
        } else {
            0
        };
        assert_eq!(tx.sol_delta(self.receipt), (ticket_rent + principal) as i64);
        assert_eq!(tx.sol_delta(self.record), record_rent as i64);
        assert_eq!(
            -tx.sol_delta(net.buyer()),
            (ticket_rent + record_rent + principal + integer(&tx.meta["fee"])) as i64
        );
        assert_eq!(tx.sol_delta(self.pool), 0);
        if self.currency.program().is_some() {
            assert_eq!(self.currency.balance(net, self.receipt, "finalized"), PRICE);
        }
        let draw = self.indexed(net, tx.slot, "pending");
        assert_eq!(draw["provider"], "ecvrf");
        assert_eq!(draw["replayRule"], "ecvrf-2");
        assert_eq!(draw["ecvrf"]["admission"]["seed"], hex(&ticket.seed));
        assert_eq!(draw["payment"], payment(self.currency, PRICE));
        assert_eq!(draw["ecvrf"]["admission"]["signature"], tx.signature);
        assert!(draw["ecvrf"]["settlement"].is_null());
        self.compare_sdk(net, &draw);
        tx.report("ECVRF purchase", json!({
            "pool":self.pool.to_string(), "receipt":self.receipt.to_string(), "record":self.record.to_string(),
            "mint": self.currency.mint().to_string(), "principal": PRICE, "receipt_rent":ticket_rent,
            "result_rent":record_rent,
            "escrow": self.currency.ata(self.receipt).map(|p|p.to_string()),
        }));
        ticket
    }

    fn indexed(&self, net: &Localnet, slot: u64, status: &str) -> Value {
        net.snapshot(&format!("/draws/{}", self.receipt), slot, |draw| {
            draw["status"] == status
        })
    }

    /// Read the draw through the SDK and match the indexed one. The SDK reads fixed-pool draws only.
    fn compare_sdk(&self, net: &Localnet, draw: &Value) {
        if self.pool == pool() {
            net.sdk("ecvrf read draw", json!({"draw":draw}), &[]);
        }
    }

    pub fn select(
        &self,
        net: &Localnet,
        ticket: &Ticket,
        output: &[u8; 64],
    ) -> (Pubkey, Option<Pubkey>, Option<Pubkey>) {
        let seed = digest(&[b"luster/gacha/ecvrf/selection/1", output]);
        if self.pool == pool() {
            (
                coin(fixed_selection(&seed, ticket.available_before[0])),
                None,
                None,
            )
        } else {
            let (tier, position) =
                weighted_selection(&seed, ticket.weights, ticket.available_before);
            let registry = prize(self.pool, tier, position);
            let prize: Prize = net.read(registry, "confirmed");
            (prize.asset, Some(registry), Some(prize.rent_payer))
        }
    }

    pub fn deliver_ix(
        &self,
        net: &Localnet,
        proof: [u8; 80],
        (asset, prize, rent_payer): (Pubkey, Option<Pubkey>, Option<Pubkey>),
    ) -> Instruction {
        let fixed = self.pool == pool();
        let base = BaseAssetV1::from_bytes(&net.account(asset, "confirmed").data).unwrap();
        let collection = match base.update_authority {
            UpdateAuthority::Collection(address) => Some(address),
            _ => None,
        };
        ix(
            DRAW,
            accounts::SettleEcvrf {
                payer: net.admin(),
                receipt: self.receipt,
                record: self.record,
                buyer: net.buyer(),
                inventory: fixed.then_some(self.pool),
                machine: (!fixed).then_some(self.pool),
                prize,
                rent_payer,
                core: accounts::CoreAsset {
                    collection,
                    ..core(asset)
                },
                system_program: SYSTEM,
            },
            instruction::SettleEcvrf { proof },
        )
    }

    /// The VRF input, once a finalized block has recorded the hash of the admission slot.
    fn input(&self, net: &Localnet, ticket: &Ticket) -> [u8; 32] {
        let record: EcvrfRecord = net.read(self.record, "finalized");
        let slot_hash = slot_hash(net, record.accepted_slot);
        digest(&[b"luster/gacha/ecvrf/input/2", &ticket.seed, &slot_hash])
    }

    pub fn proof_output(&self, net: &Localnet, ticket: &Ticket) -> (Proof, [u8; 64]) {
        let input = self.input(net, ticket);
        let proof = KEY.prove(&input);
        let output = proof.verify(&KEY.public_key(), &input).unwrap();
        (proof, output)
    }

    pub fn delivered(
        &self,
        net: &Localnet,
        tx: &Tx,
        asset: Pubkey,
        prize: Option<Pubkey>,
        (proof, output): (Proof, [u8; 64]),
    ) {
        assert_eq!(net.owner(asset, "finalized"), net.buyer());
        let ticket: Ticket = net.read(self.receipt, "finalized");
        assert!(ticket.state == TicketState::Won);
        assert_eq!(ticket.asset, asset);
        let record: EcvrfRecord = net.read(self.record, "finalized");
        let result = record.settlement.unwrap();
        assert_eq!(
            (result.proof, result.output, result.slot, result.prize),
            (proof.0, output, tx.slot, prize.unwrap_or(asset))
        );
        assert_eq!(result.slot_hash, slot_hash(net, record.accepted_slot));
        let draw = self.indexed(net, tx.slot, "settled");
        assert_eq!(draw["asset"], asset.to_string());
        assert_eq!(draw["ecvrf"]["settlement"]["signature"], tx.signature);
        assert_eq!(
            draw["ecvrf"]["settlement"]["commitment"],
            hex(&result.commitment)
        );
        assert_eq!(
            draw["ecvrf"]["settlement"]["slotHash"],
            hex(&result.slot_hash)
        );
        self.compare_sdk(net, &draw);
        net.sdk("ecvrf replay", json!({"ecvrf":draw["ecvrf"]}), &[]);
        let kind = draw["ecvrf"]["admission"]["kind"].as_str().unwrap();
        tx.report(
            &format!("ECVRF {kind} finalized witness"),
            draw["ecvrf"].clone(),
        );
        let returned = prize.map(|p| -tx.sol_delta(p)).unwrap_or_default();
        if let Some(p) = prize {
            assert_eq!(net.accounts(&[p], "finalized"), vec![None]);
        }
        tx.report("ECVRF atomic proof and delivery", json!({
            "receipt":self.receipt.to_string(), "record":self.record.to_string(), "asset":asset.to_string(),
            "registry":prize.map(|p|p.to_string()), "registry_rent_returned":returned,
            "proof":hex(&result.proof), "seed":hex(&ticket.seed), "slot_hash":hex(&result.slot_hash), "commitment":hex(&result.commitment),
        }));
    }

    pub fn refund_ix(&self) -> Instruction {
        let fixed = self.pool == pool();
        ix(
            DRAW,
            accounts::RefundEcvrf {
                receipt: self.receipt,
                record: self.record,
                inventory: fixed.then_some(self.pool),
                machine: (!fixed).then_some(self.pool),
            },
            instruction::RefundEcvrf {},
        )
    }

    fn refund(&self, net: &Localnet, current: &Ticket) -> u64 {
        let refund = net.sdk(
            "ecvrf refund",
            json!({"receipt":self.receipt.to_string(),"pool":self.pool.to_string()}),
            &[self.refund_ix()],
        );
        if net.slot() + 4 < current.deadline_slot {
            net.reject(
                &net.admin,
                &[],
                &refund,
                1,
                InventoryError::InvalidState.into(),
                &self.watched(net),
            );
        }
        net.wait_slot(current.deadline_slot);
        let tx = net.send(&net.admin, &[], &refund);
        let tx = net.success(&tx.signature, "finalized");
        assert!(tx.slot >= current.deadline_slot);
        assert!(net.read::<Ticket>(self.receipt, "finalized").state == TicketState::Refunded);
        assert!(net
            .read::<EcvrfRecord>(self.record, "finalized")
            .settlement
            .is_none());
        let draw = self.indexed(net, tx.slot, "refunded");
        assert!(draw["ecvrf"]["settlement"].is_null());
        self.compare_sdk(net, &draw);
        let replay = net.reject(
            &net.admin,
            &[],
            &refund,
            1,
            InventoryError::InvalidState.into(),
            &self.watched(net),
        );
        tx.report("ECVRF timeout refund", json!({"receipt":self.receipt.to_string(),"rejected_replay":replay.signature, "record":self.record.to_string()}));
        if self.currency.program().is_none() {
            let balance = self.currency.balance(net, net.buyer(), "finalized");
            let drain = net.send(
                &net.admin,
                &[&net.buyer],
                &[transfer(&net.buyer(), &net.admin(), balance)],
            );
            net.success(&drain.signature, "finalized");
            assert_eq!(net.accounts(&[net.buyer()], "finalized"), vec![None]);
            let claim = claim_ix(net, self.pool, self.receipt, self.currency, net.buyer());
            let attempt = net.submit(&net.admin, &[], &[claim]);
            let rejected = net.transaction(&attempt, "finalized");
            let buyer_index = rejected
                .keys
                .iter()
                .position(|key| *key == net.buyer())
                .unwrap();
            assert_eq!(
                rejected.meta["err"],
                json!({"InsufficientFundsForRent":{"account_index":buyer_index}})
            );
            assert!(!net.read::<Ticket>(self.receipt, "finalized").claimed);
            assert_eq!(net.accounts(&[net.buyer()], "finalized"), vec![None]);
            let top_up = net.send(
                &net.admin,
                &[],
                &[transfer(&net.admin(), &net.buyer(), balance)],
            );
            net.success(&top_up.signature, "finalized");
        }
        let claimed = claim(net, self.receipt, self.currency, &tx, true);
        self.compare_sdk(net, &claimed);
        tx.slot
    }
}

/// Reads the SlotHashes account and waits while the finalized bank is `slot` itself.
fn slot_hash(net: &Localnet, slot: u64) -> [u8; 32] {
    eventually(&format!("finalized hash of slot {slot}"), || {
        let account = net.account(sysvar::slot_hashes::ID, "finalized");
        let (count, rows) = account.data.split_first_chunk::<8>().unwrap();
        rows.as_chunks::<40>()
            .0
            .iter()
            .take(usize::from_le_bytes(*count))
            .find(|row| row[..8] == slot.to_le_bytes())
            .map(|row| row[8..].try_into().unwrap())
    })
}

/// Runs a signed purchase on a fork of the ledger and compares it with the admission that landed.
fn admit_twice(net: &Localnet, order: &Order, build: &[Instruction]) -> Tx {
    let simulated = net.simulate(&net.buyer, build, &[order.receipt, order.record]);
    let read = |account: &super::rpc::Account| {
        EcvrfRecord::try_deserialize(&mut account.data.as_slice()).unwrap()
    };
    let earlier = read(&simulated[1]);
    let earlier_seed = Ticket::try_deserialize(&mut simulated[0].data.as_slice())
        .unwrap()
        .seed;
    net.wait_slot(earlier.accepted_slot + 1);
    let purchase = net.send(&net.buyer, &[], build);
    let landed: EcvrfRecord = net.read(order.record, "confirmed");
    assert!(landed.accepted_slot > earlier.accepted_slot);
    assert_eq!(landed.quote_digest, earlier.quote_digest);
    assert_eq!(landed.snapshot, earlier.snapshot);
    let landed_seed = net.read::<Ticket>(order.receipt, "confirmed").seed;
    assert_ne!(landed_seed, earlier_seed);
    purchase
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn fixed_admission(net: &Localnet, stage: &str, slot: u64, remaining: u32, blocked: bool) {
    let address = pool();
    let snapshot = net.snapshot_at(&format!("/pools/{address}"), slot, |_| true);
    let indexed = &snapshot["data"];
    let inventory: Pool = net.read(address, "finalized");
    assert_eq!(inventory.available.count_ones(), remaining);
    assert_eq!(
        inventory.queue.len() - usize::from(inventory.settled),
        usize::from(blocked)
    );
    assert_eq!(indexed["remaining"], remaining);
    assert_eq!(indexed["open"], true);
    let reason = blocked.then_some("pending");
    assert_eq!(
        indexed["ecvrfAdmission"],
        json!({"open": !blocked, "reason": reason})
    );
    net.sdk(
        "ecvrf read admission",
        json!({"admission":indexed["ecvrfAdmission"]}),
        &[],
    );
    println!(
        "Fixed ECVRF admission {stage}: txSlot={slot} finalizedSlot={} remaining={remaining} admission={}",
        snapshot["finalized"]["slot"], indexed["ecvrfAdmission"]
    );
}

fn reject_changed_quotes(net: &Localnet, currency: Currency) {
    use payments::DrawError::*;
    let order = Order::new(net, pool(), currency, &net.admin, PRICE);
    let quote = order.quote;
    #[rustfmt::skip]
    let changes = [
        (Quote { program: payments::ID, ..quote }, WrongProgram),
        (Quote { buyer: net.admin(), ..quote }, WrongBuyer),
        (Quote { request_id: request_id(), ..quote }, WrongRequest),
        (Quote { treasury: net.buyer(), ..quote }, WrongTreasury),
        (Quote { mint: payments::ID, ..quote }, WrongMint),
        (Quote { amount: 0, ..quote }, InsufficientPayment),
        (Quote { expires_at: 0, ..quote }, QuoteExpired),
    ];
    for (changed, error) in changes {
        net.reject(
            &net.admin,
            &[&net.buyer],
            &order.requote(net, changed),
            2,
            error.into(),
            &order.watched(net),
        );
    }
    // Escrow must return exactly what it collected, so a transfer-fee mint is refused.
    let fee_token = mint(net, spl_token_2022_interface::ID, true);
    let order = Order::new(net, pool(), fee_token, &net.admin, PRICE);
    net.reject(
        &net.admin,
        &[&net.buyer],
        &order.request,
        2,
        InventoryError::InvalidPayment.into(),
        &order.watched(net),
    );
}

fn deliver_collection_prize(net: &Localnet, currency: Currency) {
    let machine = create_machine(net, 92, currency, PRICE, 96);
    let collection = Keypair::new();
    let asset = Keypair::new();
    let address = collection.pubkey();
    let asset_key = asset.pubkey();
    let registry = prize(machine, 0, 0);
    let admin = net.admin();
    net.send(
        &net.admin,
        &[&collection, &asset],
        &[
            CreateCollectionV2 {
                collection: address,
                update_authority: Some(admin),
                payer: admin,
                system_program: SYSTEM,
            }
            .instruction(CreateCollectionV2InstructionArgs {
                name: "Weighted prize collection".into(),
                uri: "https://example.org/collection".into(),
                plugins: None,
                external_plugin_adapters: None,
            }),
            CreateV2 {
                asset: asset_key,
                collection: Some(address),
                authority: Some(admin),
                payer: admin,
                owner: Some(admin),
                update_authority: None,
                system_program: SYSTEM,
                log_wrapper: None,
            }
            .instruction(CreateV2InstructionArgs {
                data_state: DataState::AccountState,
                name: "Collection prize".into(),
                uri: "https://example.org/prize".into(),
                plugins: None,
                external_plugin_adapters: None,
            }),
            UpdateCollectionV1 {
                collection: address,
                payer: admin,
                authority: Some(admin),
                new_update_authority: Some(machine),
                system_program: SYSTEM,
                log_wrapper: None,
            }
            .instruction(UpdateCollectionV1InstructionArgs {
                new_name: None,
                new_uri: None,
            }),
            ix(
                DRAW,
                accounts::RegisterPrize {
                    payer: admin,
                    admin,
                    pool: machine,
                    prize: registry,
                    core: accounts::CoreAsset {
                        collection: Some(address),
                        ..core(asset_key)
                    },
                    system_program: SYSTEM,
                },
                instruction::RegisterPrize {
                    tier: 0,
                    position: 0,
                    declared_value: 200_000,
                },
            ),
            configuration(machine, admin, KEY.public_key().0),
        ],
    );
    let order = Order::new(net, machine, currency, &net.admin, PRICE);
    let purchase = net.send(&net.buyer, &[], &order.build(net));
    let ticket = order.admitted(net, &net.success(&purchase.signature, "finalized"));
    let (proof, output) = order.proof_output(net, &ticket);
    let selected = (asset_key, Some(registry), Some(admin));
    assert_eq!(order.select(net, &ticket, &output), selected);
    let built = net.sdk(
        "ecvrf delivery",
        json!({"payer":admin.to_string(), "receipt":order.receipt.to_string(), "proof":hex(&proof.0)}),
        &[order.deliver_ix(net, proof.0, selected)],
    );
    let tx = net.send(&net.admin, &[], &built);
    let tx = net.success(&tx.signature, "finalized");
    order.delivered(net, &tx, asset_key, Some(registry), (proof, output));
    let delivered = BaseAssetV1::from_bytes(&net.account(asset_key, "finalized").data).unwrap();
    assert_eq!(
        delivered.update_authority,
        UpdateAuthority::Collection(address)
    );
    tx.report(
        "ECVRF collection prize delivered",
        json!({"asset":asset_key.to_string(),"collection":address.to_string(),"owner":delivered.owner.to_string()}),
    );
    claim(net, order.receipt, currency, &tx, false);
}

pub fn run(net: &Localnet) {
    initialize(net, true);
    let token = mint(net, spl_token_interface::ID, false);
    let token22 = mint(net, spl_token_2022_interface::ID, false);
    let machine = create_machine(net, 91, token, PRICE, 87);
    token.mint_to(net, machine, 50_000);
    let assets = [
        register_asset(net, machine, 0, 0),
        register_asset(net, machine, 1, 1),
    ];
    seed(net);
    net.reject(
        &net.admin,
        &[&net.buyer],
        &[configuration(pool(), net.buyer(), KEY.public_key().0)],
        1,
        anchor_lang::error::ErrorCode::ConstraintHasOne.into(),
        &[pool()],
    );
    // Enrollment below differs from these attempts only in the key.
    for key in [
        [0; 32],
        invalid_points::NONCANONICAL,
        invalid_points::MIXED_ORDER,
    ] {
        net.reject(
            &net.admin,
            &[],
            &[configuration(pool(), net.admin(), key)],
            1,
            InventoryError::InvalidPolicy.into(),
            &[pool(), pda(DRAW, &[b"ecvrf-config", pool().as_ref()])],
        );
    }
    let configured = net.send(
        &net.admin,
        &[],
        &[
            configuration(pool(), net.admin(), KEY.public_key().0),
            configuration(machine, net.admin(), KEY.public_key().0),
        ],
    );
    fixed_admission(net, "before purchase", configured.slot, 100, false);

    let wrong_signer = Order::new(net, pool(), Currency::Sol, &net.buyer, PRICE);
    net.reject(
        &net.admin,
        &[&net.buyer],
        &wrong_signer.request,
        2,
        payments::DrawError::WrongQuoteSigner.into(),
        &wrong_signer.watched(net),
    );
    let wrong_price = Order::new(net, machine, token, &net.admin, PRICE + 1);
    net.reject(
        &net.admin,
        &[&net.buyer],
        &wrong_price.request,
        2,
        InventoryError::InvalidPayment.into(),
        &wrong_price.watched(net),
    );
    reject_changed_quotes(net, token);

    let fixed = Order::new(net, pool(), Currency::Sol, &net.admin, PRICE);
    let duplicate = Order::new(net, pool(), Currency::Sol, &net.admin, PRICE);
    let weighted = Order::new(net, machine, token, &net.admin, PRICE);
    let built = [fixed.build(net), duplicate.build(net), weighted.build(net)];
    let fixed_sig = net.submit(&net.buyer, &[], &built[0]);
    let competing_sig = net.submit(&net.buyer, &[], &built[1]);
    let weighted_sig = net.submit(&net.buyer, &[], &built[2]);
    let first = net.transaction(&fixed_sig, "finalized");
    let second = net.transaction(&competing_sig, "finalized");
    let (fixed, fixed_tx, lost, rejected) = if first.meta["err"].is_null() {
        (fixed, first, duplicate, second)
    } else {
        (duplicate, second, fixed, first)
    };
    assert!(fixed_tx.meta["err"].is_null());
    assert_eq!(
        rejected.meta["err"],
        json!({"InstructionError":[2,{"Custom":u32::from(InventoryError::WaitForHead)}]})
    );
    net.sdk(
        "ecvrf classify rejection",
        json!({"meta":rejected.meta,"reason":"pending"}),
        &[],
    );
    assert!(net
        .accounts(&[lost.receipt, lost.record], "finalized")
        .iter()
        .all(Option::is_none));
    assert_eq!(
        rejected.sol_delta(net.buyer()),
        -(integer(&rejected.meta["fee"]) as i64)
    );
    let f = fixed.admitted(net, &fixed_tx);
    fixed_admission(net, "ECVRF pending", fixed_tx.slot, 100, true);
    let w = weighted.admitted(net, &net.success(&weighted_sig, "finalized"));

    let (f_proof, f_output) = fixed.proof_output(net, &f);
    let (w_proof, w_output) = weighted.proof_output(net, &w);
    let f_selection = fixed.select(net, &f, &f_output);
    let w_selection = weighted.select(net, &w, &w_output);
    let wrong_serial = if f_selection.0 == coin(1) { 2 } else { 1 };
    let checks = [
        (
            fixed.deliver_ix(net, w_proof.0, f_selection),
            InventoryError::WrongProof,
        ),
        (
            fixed.deliver_ix(
                net,
                SecretKey([78; 32]).prove(&fixed.input(net, &f)).0,
                f_selection,
            ),
            InventoryError::WrongProof,
        ),
        (
            fixed.deliver_ix(net, f_proof.0, (coin(wrong_serial), None, None)),
            InventoryError::WrongAsset,
        ),
    ];
    for (instruction, error) in checks {
        let mut watched = fixed.watched(net);
        watched.extend([f_selection.0, coin(wrong_serial)]);
        net.reject(&net.admin, &[], &[instruction], 1, error.into(), &watched);
    }
    // The same ticket is delivered with the original proof below, so only Gamma causes these.
    for gamma in [invalid_points::NONCANONICAL, invalid_points::MIXED_ORDER] {
        let mut proof = f_proof.0;
        proof[..32].copy_from_slice(&gamma);
        let failed = net.reject(
            &net.admin,
            &[],
            &[fixed.deliver_ix(net, proof, f_selection)],
            1,
            InventoryError::WrongProof.into(),
            &fixed.watched(net),
        );
        // Anchor logs a source location for the admission check and none for the verifier's error.
        assert!(
            failed.meta["logMessages"]
                .to_string()
                .contains("AnchorError thrown in programs/gacha/src/ecvrf.rs"),
            "{}",
            failed.meta
        );
    }
    let other = *assets
        .iter()
        .find(|&&asset| asset != w_selection.0)
        .unwrap();
    net.reject(
        &net.admin,
        &[],
        &[weighted.deliver_ix(net, w_proof.0, (other, w_selection.1, w_selection.2))],
        1,
        InventoryError::InvalidPrize.into(),
        &[weighted.receipt, weighted.record, w_selection.0, other],
    );
    net.sdk("ecvrf replay", json!({"ecvrf":fixed.indexed(net, fixed_tx.slot, "pending")["ecvrf"],"proof":hex(&f_proof.0)}), &[]);
    let built = [(&fixed, f_selection, &f_proof), (&weighted, w_selection, &w_proof)].map(|(o, selected, proof)| {
        net.sdk("ecvrf delivery", json!({"payer":net.admin().to_string(), "receipt":o.receipt.to_string(), "proof":hex(&proof.0)}),
            &[o.deliver_ix(net, proof.0, selected)])
    });
    let first = net.submit(&net.admin, &[], &built[0]);
    let weighted_win = net.submit(&net.admin, &[], &built[1]);
    let repeat = net.submit(&net.admin, &[], &built[0]);
    let first = net.transaction(&first, "finalized");
    let second = net.transaction(&repeat, "finalized");
    let (fixed_win, repeat) = if first.meta["err"].is_null() {
        (first, second)
    } else {
        (second, first)
    };
    assert!(
        fixed_win.meta["err"].is_null(),
        "fixed settlements at slots {} and {}, deadline {}: {} / {}",
        fixed_win.slot,
        repeat.slot,
        f.deadline_slot,
        fixed_win.meta,
        repeat.meta
    );
    let weighted_win = net.success(&weighted_win, "finalized");
    assert_eq!(
        repeat.meta["err"],
        json!({"InstructionError":[1,{"Custom":u32::from(InventoryError::InvalidState)}]})
    );
    repeat.report(
        "ECVRF settlement replay",
        json!({"receipt":fixed.receipt.to_string()}),
    );
    fixed.delivered(net, &fixed_win, f_selection.0, None, (f_proof, f_output));
    fixed_admission(net, "after ECVRF delivery", fixed_win.slot, 99, false);
    // The delivery changed the stock that the losing purchase had quoted.
    let stale = net.reject(
        &net.admin,
        &[&net.buyer],
        &lost.request,
        2,
        payments::DrawError::WrongRequest.into(),
        &lost.watched(net),
    );
    net.sdk(
        "ecvrf classify rejection",
        json!({"meta":stale.meta,"reason":"staleQuote"}),
        &[],
    );
    weighted.delivered(
        net,
        &weighted_win,
        w_selection.0,
        w_selection.1,
        (w_proof, w_output),
    );
    net.sdk("ecvrf delivery", json!({"payer":net.admin().to_string(), "receipt":fixed.receipt.to_string(), "proof":hex(&f_proof.0)}), &[]);
    let rotate_treasury = |treasury| {
        let update = ix(
            payments::ID,
            payments::accounts::UpdatePaidConfig {
                admin: net.admin(),
                config: config(),
            },
            payments::instruction::UpdatePaidConfig {
                quote_signer: net.admin(),
                treasury,
            },
        );
        let tx = net.send(&net.admin, &[], &[update]);
        net.success(&tx.signature, "finalized");
    };
    rotate_treasury(net.buyer());
    let claimed = claim(net, fixed.receipt, fixed.currency, &fixed_win, false);
    rotate_treasury(net.treasury);
    fixed.compare_sdk(net, &claimed);
    let paid = claim(net, weighted.receipt, token, &weighted_win, false);
    buyback(
        net,
        weighted.receipt,
        token,
        paid,
        net.read::<Ticket>(weighted.receipt, "finalized").position,
        50_000,
    );

    let fixed = Order::new(net, pool(), Currency::Sol, &net.admin, PRICE);
    let weighted = Order::new(net, machine, token22, &net.admin, PRICE);
    let f_request = net.submit(&net.buyer, &[], &fixed.build(net));
    let w_request = net.submit(&net.buyer, &[], &weighted.build(net));
    let f = fixed.admitted(net, &net.success(&f_request, "finalized"));
    let w = weighted.admitted(net, &net.success(&w_request, "finalized"));
    let pending_claim = net.reject(
        &net.admin,
        &[],
        &[claim_ix(
            net,
            fixed.pool,
            fixed.receipt,
            Currency::Sol,
            net.treasury,
        )],
        1,
        InventoryError::InvalidState.into(),
        &fixed.watched(net),
    );
    assert!(pending_claim.meta["logMessages"]
        .to_string()
        .contains("Error Code: InvalidState."));
    let (proof, output) = fixed.proof_output(net, &f);
    let selected = fixed.select(net, &f, &output);
    let mut malformed = proof.0;
    malformed[0..32].fill(0);
    let failed = net.reject(
        &net.admin,
        &[],
        &[fixed.deliver_ix(net, malformed, selected)],
        1,
        InventoryError::WrongProof.into(),
        &fixed.watched(net),
    );
    failed.report(
        "ECVRF invalid proof attempt",
        json!({"receipt":fixed.receipt.to_string(), "error":failed.meta["err"]}),
    );
    net.wait_slot(f.deadline_slot);
    net.reject(
        &net.admin,
        &[],
        &[fixed.deliver_ix(net, proof.0, selected)],
        1,
        InventoryError::InvalidState.into(),
        &fixed.watched(net),
    );
    let refunded = fixed.refund(net, &f);
    fixed_admission(net, "after ECVRF timeout refund", refunded, 99, false);
    weighted.refund(net, &w);
    assert_eq!(net.owner(selected.0, "finalized"), pool());
    assert_eq!(net.read::<Machine>(machine, "finalized").pending, None);
    deliver_collection_prize(net, token);

    let replacement = Order::new(net, pool(), Currency::Sol, &net.admin, PRICE);
    let purchase = admit_twice(net, &replacement, &replacement.build(net));
    let purchase = net.success(&purchase.signature, "finalized");
    assert_ne!(replacement.receipt, fixed.receipt);
    replacement.admitted(net, &purchase);
    let previous: Ticket = net.read(fixed.receipt, "finalized");
    assert!(previous.state == TicketState::Refunded && previous.claimed);
    fixed_admission(
        net,
        "purchase after timeout refund",
        purchase.slot,
        99,
        true,
    );
}
