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
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_sdk_ids::sysvar;
use solana_signer::Signer;
use solana_system_interface::instruction::transfer;

pub const PRICE: u64 = 120_000;
const DEPLOYMENT: [u8; 32] = [97; 32];
pub const KEY: SecretKey = SecretKey([79; 32]);

fn via_cpi(mut instruction: Instruction) -> Instruction {
    assert_eq!(instruction.program_id, DRAW);
    instruction
        .accounts
        .push(AccountMeta::new_readonly(DRAW, false));
    instruction.program_id = Pubkey::new_from_array([17; 32]);
    instruction
}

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

/// The program ignores bytes after the arguments, so the indexer and the SDK must read such a call too.
fn with_extra_byte(mut instruction: Instruction) -> Instruction {
    instruction.data.push(0);
    instruction
}

impl Order {
    pub fn new(
        net: &Localnet,
        pool_key: Pubkey,
        currency: Currency,
        signer: &Keypair,
        price: u64,
    ) -> Self {
        Self::with_expiry(
            net,
            pool_key,
            currency,
            signer,
            price,
            chain_time(net, "confirmed") + 900,
        )
    }

    pub fn with_expiry(
        net: &Localnet,
        pool_key: Pubkey,
        currency: Currency,
        signer: &Keypair,
        price: u64,
        expires_at: i64,
    ) -> Self {
        Self::with_prefix(
            net, pool_key, currency, signer, price, expires_at, expires_at,
        )
    }

    fn with_prefix(
        net: &Localnet,
        pool_key: Pubkey,
        currency: Currency,
        signer: &Keypair,
        price: u64,
        expires_at: i64,
        prefix: i64,
    ) -> Self {
        let mut nonce = request_id();
        nonce[..8].copy_from_slice(&prefix.to_le_bytes());
        Self::with_nonce(net, pool_key, currency, signer, price, expires_at, nonce)
    }

    fn with_nonce(
        net: &Localnet,
        pool_key: Pubkey,
        currency: Currency,
        signer: &Keypair,
        price: u64,
        expires_at: i64,
        nonce: [u8; 16],
    ) -> Self {
        let fixed = pool_key == pool();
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
            expires_at,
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

    fn refund(&self, net: &Localnet, current: &Ticket, cpi: bool) -> Tx {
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
        let sent = if cpi {
            vec![via_cpi(refund[0].clone())]
        } else {
            vec![with_extra_byte(refund[0].clone())]
        };
        let tx = net.send(&net.admin, &[], &sent);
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
        tx
    }

    /// A refund cannot reach a wallet without lamports. It arrives once the wallet holds some.
    fn claim_after_top_up(&self, net: &Localnet, refunded: &Tx) {
        let balance = self.currency.balance(net, net.buyer(), "finalized");
        let drain = net.send(
            &net.admin,
            &[&net.buyer],
            &[transfer(&net.buyer(), &net.admin(), balance)],
        );
        net.success(&drain.signature, "finalized");
        assert_eq!(net.accounts(&[net.buyer()], "finalized"), vec![None]);
        let direct = claim_ix(net, self.pool, self.receipt, self.currency, net.buyer());
        let attempt = net.submit(&net.admin, &[], &[direct]);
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
        let claimed = claim(net, self.receipt, self.currency, refunded, true);
        self.compare_sdk(net, &claimed);
    }

    fn capture_proof(&self, net: &Localnet, purchase_signature: &str) -> Vec<u8> {
        net.sdk_output(
            "ecvrf capture proof",
            json!({"receipt":self.receipt.to_string(),"purchaseSignature":purchase_signature}),
        )
    }

    fn close_ix(&self, net: &Localnet) -> Instruction {
        ix(
            DRAW,
            accounts::CloseEcvrfTicket {
                receipt: self.receipt,
                record: self.record,
                buyer: net.buyer(),
                event_authority: pda(DRAW, &[b"__event_authority"]),
                program: DRAW,
            },
            instruction::CloseEcvrfTicket {},
        )
    }

    fn wait_closable(&self, net: &Localnet, ticket: &Ticket) {
        let elapsed_slot = (ticket.deadline_slot + 257).max(
            if ticket.state == TicketState::Won && ticket.buyback_amount > 0 {
                ticket.buyback_until + 1
            } else {
                0
            },
        );
        while net.slot() < elapsed_slot {
            net.wait_slot((net.slot() + 120).min(elapsed_slot));
        }
        eventually("purchase quote expiry", || {
            (chain_time(net, "confirmed") > self.quote.expires_at).then_some(())
        });
    }

    /// Closes the ticket and repeats its purchase in one transaction. The pool must still have the
    /// terms of the purchase, so that only the expiry stops the old quote.
    fn reject_close_and_repeat(&self, net: &Localnet, janitor: &Keypair) {
        self.wait_closable(net, &net.read(self.receipt, "confirmed"));
        if self.currency.program().is_some() {
            self.currency.create_ata(net, self.receipt);
        }
        let refused = net.reject(
            janitor,
            &[&net.buyer],
            &[&[self.close_ix(net)], &self.request[..]].concat(),
            3,
            payments::DrawError::QuoteExpired.into(),
            &self.watched(net),
        );
        refused.report(
            "close and repeated purchase rejected",
            json!({"receipt":self.receipt.to_string(),"error":"QuoteExpired"}),
        );
    }

    fn close(
        &self,
        net: &Localnet,
        janitor: &Keypair,
        proof: &[u8],
        cpi: bool,
        claim_refund: bool,
    ) {
        let receipt = self.receipt.to_string();
        let ticket: Ticket = net.read(self.receipt, "confirmed");
        let rent = [self.receipt, self.record]
            .iter()
            .map(|&address| net.rent(net.account(address, "finalized").data.len()))
            .sum::<u64>();
        let close = self.close_ix(net);
        let mut instructions = net.sdk(
            "ecvrf close",
            json!({"receipt":receipt,"buyer":net.buyer().to_string()}),
            std::slice::from_ref(&close),
        );
        self.wait_closable(net, &ticket);
        let principal = if claim_refund {
            assert!(ticket.state == TicketState::Refunded && !ticket.claimed);
            assert_eq!(Currency::Sol.balance(net, net.buyer(), "finalized"), 0);
            let claim = claim_ix(net, self.pool, self.receipt, self.currency, net.buyer());
            let failed = net.submit(janitor, &[], std::slice::from_ref(&claim));
            let failed = net.transaction(&failed, "finalized");
            assert_eq!(
                failed.meta["err"],
                json!({"InsufficientFundsForRent":{"account_index":failed.keys.iter().position(|&key| key == net.buyer()).unwrap()}})
            );
            failed.report(
                "zero-balance claim rejected",
                json!({"error":failed.meta["err"]}),
            );
            instructions.insert(0, claim);
            ticket.amount
        } else {
            assert!(ticket.claimed);
            0
        };
        instructions = if cpi {
            instructions.into_iter().map(via_cpi).collect()
        } else {
            instructions.into_iter().map(with_extra_byte).collect()
        };
        let before = Currency::Sol.balance(net, net.buyer(), "finalized");
        let tx = net.send(janitor, &[], &instructions);
        let tx = net.success(&tx.signature, "finalized");
        let after = Currency::Sol.balance(net, net.buyer(), "finalized");
        assert_eq!(after - before, rent + principal);
        assert_eq!(tx.sol_delta(net.buyer()), (rent + principal) as i64);
        assert_eq!(
            net.accounts(&[self.receipt, self.record], "finalized"),
            vec![None, None]
        );
        let mut draw = net.snapshot(&format!("/draws/{receipt}"), tx.slot, |row| {
            row["close"]["signature"] == tx.signature
        });
        assert_eq!(draw["close"]["returnedLamports"], rent.to_string());
        assert_eq!(draw["close"]["slot"], tx.slot);
        if self.pool == pool() {
            draw.as_object_mut().unwrap().remove("close");
            self.compare_sdk(net, &draw);
        }
        let restored = net.sdk_output(
            "ecvrf restore proof",
            json!({"receipt":receipt,"closeSignature":tx.signature,"purchaseSignature":draw["ecvrf"]["admission"]["signature"]}),
        );
        assert_eq!(restored, proof);
        let gacha_compute = format!("Program {DRAW} consumed ");
        let close_units = tx.meta["logMessages"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .find_map(|line| {
                line.as_str()?
                    .strip_prefix(&gacha_compute)?
                    .split_once(' ')?
                    .0
                    .parse::<u64>()
                    .ok()
            })
            .unwrap();
        tx.report(
            "ECVRF close and proof",
            json!({
                "receipt":receipt,"cpi":cpi,"rent":rent,"principal":principal,
                "buyer_before":before,"buyer_after":after,"close_units":close_units,
                "transaction_units":tx.meta["computeUnitsConsumed"],
            }),
        );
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

/// Admission includes the second of the expiry. A close needs a later second.
fn quote_expiry_is_inclusive(net: &Localnet) {
    let expired =
        json!({"InstructionError":[2,{"Custom":u32::from(payments::DrawError::QuoteExpired)}]});
    // The chain clock can skip a second, so another quote may be needed to see both.
    for _ in 0..5 {
        let expires_at = chain_time(net, "confirmed") + 4;
        let order = Order::with_expiry(net, pool(), Currency::Sol, &net.admin, PRICE, expires_at);
        let (mut last_second, mut next_second) = (false, false);
        loop {
            let (now, error) = net.simulated_at(&net.buyer, &order.request);
            if now <= expires_at {
                assert_eq!(error, Value::Null, "at {now}, expiry {expires_at}");
            } else {
                assert_eq!(error, expired, "at {now}, expiry {expires_at}");
            }
            last_second |= now == expires_at;
            next_second |= now == expires_at + 1;
            if now > expires_at {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        if last_second && next_second {
            println!("Quote accepted at its expiry {expires_at} and rejected one second later");
            return;
        }
    }
    panic!("the chain clock skipped every quote expiry");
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
    let bytes = quote.encode();
    let short_quote = bytes[..151].to_vec();
    let mut short_request = order.request[1].clone();
    short_request.data = instruction::RequestEcvrf {
        pool_key: order.pool,
        request_id: order.nonce,
        quote: short_quote.clone(),
    }
    .data();
    net.reject(
        &net.admin,
        &[&net.buyer],
        &[signed(&net.admin, &short_quote), short_request],
        2,
        MalformedQuote.into(),
        &order.watched(net),
    );
    let wrong_expiry = Quote {
        expires_at: quote.expires_at + 1,
        ..quote
    };
    net.reject(
        &net.admin,
        &[&net.buyer],
        &order.requote(net, wrong_expiry),
        2,
        InventoryError::InvalidRequestId.into(),
        &order.watched(net),
    );
    let long_quote = Order::with_expiry(
        net,
        pool(),
        currency,
        &net.admin,
        PRICE,
        chain_time(net, "confirmed") + 3_660,
    );
    net.reject(
        &net.admin,
        &[&net.buyer],
        &long_quote.request,
        2,
        InventoryError::QuoteTtlTooLong.into(),
        &long_quote.watched(net),
    );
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
    quote_expiry_is_inclusive(net);

    let expiry = chain_time(net, "confirmed") + 85;
    let fixed = Order::with_expiry(net, pool(), Currency::Sol, &net.admin, PRICE, expiry);
    let duplicate = Order::with_expiry(net, pool(), Currency::Sol, &net.admin, PRICE, expiry);
    let weighted = Order::with_expiry(net, machine, token, &net.admin, PRICE, expiry);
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
    assert_eq!(integer(&fixed_tx.meta["fee"]), 10_000);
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
    let fixed_proof = fixed.capture_proof(net, &fixed_tx.signature);
    let weighted_proof = weighted.capture_proof(net, &weighted_sig);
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
    let won = [(fixed, fixed_proof), (weighted, weighted_proof)];

    let expiry = chain_time(net, "confirmed") + 85;
    let fixed = Order::with_expiry(net, pool(), Currency::Sol, &net.admin, PRICE, expiry);
    let weighted = Order::with_expiry(net, machine, token22, &net.admin, PRICE, expiry);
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
    let refunded = fixed.refund(net, &f, true);
    let refunded_proof = fixed.capture_proof(net, &f_request);
    fixed_admission(net, "after ECVRF timeout refund", refunded.slot, 99, false);
    let token_refund = weighted.refund(net, &w, false);
    let token_proof = weighted.capture_proof(net, &w_request);
    let claimed = claim(net, weighted.receipt, token22, &token_refund, true);
    weighted.compare_sdk(net, &claimed);
    assert_eq!(net.owner(selected.0, "finalized"), pool());
    assert_eq!(net.read::<Machine>(machine, "finalized").pending, None);
    deliver_collection_prize(net, token);

    let replacement = Order::new(net, pool(), Currency::Sol, &net.admin, PRICE);
    let purchase = admit_twice(net, &replacement, &replacement.build(net));
    let purchase = net.success(&purchase.signature, "finalized");
    assert_ne!(replacement.receipt, fixed.receipt);
    replacement.admitted(net, &purchase);
    let previous: Ticket = net.read(fixed.receipt, "finalized");
    assert!(previous.state == TicketState::Refunded && !previous.claimed);
    fixed_admission(
        net,
        "purchase after timeout refund",
        purchase.slot,
        99,
        true,
    );

    let janitor = Keypair::new();
    let transfer =
        |from, to, lamports| solana_system_interface::instruction::transfer(&from, &to, lamports);
    net.send(
        &net.admin,
        &[],
        &[transfer(net.admin(), janitor.pubkey(), 50_000_000)],
    );
    for (order, proof) in &won {
        order.close(net, &janitor, proof, false, false);
    }
    weighted.reject_close_and_repeat(net, &janitor);
    weighted.close(net, &janitor, &token_proof, false, false);

    let closed_order = &won[1].0;
    let renewed = Order::with_nonce(
        net,
        closed_order.pool,
        closed_order.currency,
        &net.admin,
        PRICE,
        chain_time(net, "confirmed") + 60,
        closed_order.nonce,
    );
    assert_eq!(renewed.receipt, closed_order.receipt);
    assert_eq!(renewed.record, closed_order.record);
    assert_eq!(
        net.accounts(&[renewed.receipt, renewed.record], "confirmed"),
        vec![None, None]
    );
    let refused = net.reject(
        &net.admin,
        &[&net.buyer],
        &renewed.request,
        2,
        InventoryError::InvalidRequestId.into(),
        &renewed.watched(net),
    );
    refused.report(
        "renewed quote for closed request rejected",
        json!({"error":"InvalidRequestId"}),
    );
    // A closed pre-update ticket leaves the same empty addresses. Its ID can start with a negative time.
    let expiry = chain_time(net, "confirmed") + 60;
    let negative = Order::with_prefix(net, machine, token, &net.admin, PRICE, expiry, -1);
    assert_eq!(
        net.accounts(&[negative.receipt, negative.record], "confirmed"),
        vec![None, None]
    );
    net.reject(
        &net.admin,
        &[&net.buyer],
        &negative.request,
        2,
        InventoryError::InvalidRequestId.into(),
        &negative.watched(net),
    );

    let ticket: Ticket = net.read(replacement.receipt, "confirmed");
    let refunded = replacement.refund(net, &ticket, false);
    replacement.claim_after_top_up(net, &refunded);

    let buyer_balance = Currency::Sol.balance(net, net.buyer(), "confirmed");
    let drained = net.send(
        &net.admin,
        &[&net.buyer],
        &[transfer(net.buyer(), net.admin(), buyer_balance)],
    );
    net.success(&drained.signature, "finalized");
    fixed.close(net, &janitor, &refunded_proof, true, true);
    net.send(
        &net.admin,
        &[],
        &[transfer(net.admin(), net.buyer(), buyer_balance)],
    );
}

fn admit(net: &Localnet, order: &Order) -> (Tx, Ticket) {
    let tx = net.send(&net.buyer, &[], &order.request);
    let tx = net.success(&tx.signature, "finalized");
    let ticket = order.admitted(net, &tx);
    (tx, ticket)
}

fn deliver(net: &Localnet, order: &Order, ticket: &Ticket) -> Tx {
    let (proof, output) = order.proof_output(net, ticket);
    let selection = order.select(net, ticket, &output);
    let sent = net.send(
        &net.admin,
        &[],
        &[order.deliver_ix(net, proof.0, selection)],
    );
    let tx = net.success(&sent.signature, "finalized");
    order.delivered(net, &tx, selection.0, selection.1, (proof, output));
    tx
}

/// The recovery build has no close instruction, so the ticket stays.
fn reject_close(net: &Localnet, order: &Order) {
    let refused = net.reject(
        &net.admin,
        &[],
        &[order.close_ix(net)],
        1,
        anchor_lang::error::ErrorCode::InstructionFallbackNotFound.into(),
        &[order.receipt, order.record],
    );
    refused.report(
        "close rejected on recovery ELF",
        json!({"error":"InstructionFallbackNotFound"}),
    );
}

/// Every build since the update refuses an ID without the quote's expiry and a quote over an hour long.
fn reject_request_ids(net: &Localnet, pool: Pubkey, currency: Currency, nonce: [u8; 16]) {
    let now = chain_time(net, "confirmed");
    let untimed = Order::with_nonce(net, pool, currency, &net.admin, PRICE, now + 60, nonce);
    let long = Order::with_expiry(net, pool, currency, &net.admin, PRICE, now + 3_660);
    for (order, error, name) in [
        (
            untimed,
            InventoryError::InvalidRequestId,
            "InvalidRequestId",
        ),
        (long, InventoryError::QuoteTtlTooLong, "QuoteTtlTooLong"),
    ] {
        assert_eq!(
            net.accounts(&[order.receipt, order.record], "confirmed"),
            vec![None, None]
        );
        let refused = net.reject(
            &net.admin,
            &[&net.buyer],
            &order.request,
            2,
            error.into(),
            &order.watched(net),
        );
        refused.report(
            "purchase ID or expiry rejected",
            json!({"receipt":order.receipt.to_string(),"error":name}),
        );
    }
}

/// Runs on a validator that starts with the recovery build, without the previous ELF.
pub fn recovery_build(net: &Localnet) {
    initialize(net, false);
    let token = mint(net, spl_token_interface::ID, false);
    let machine = create_machine(net, 94, token, PRICE, 256);
    register_asset(net, machine, 0, 0);
    let policy = net.read::<Machine>(machine, "confirmed").policy;
    net.send(
        &net.admin,
        &[],
        &[
            update_machine(net, machine, policy, false),
            configuration(machine, net.admin(), KEY.public_key().0),
        ],
    );
    let mut nonce = request_id();
    nonce[..8].copy_from_slice(&(-1_i64).to_le_bytes());
    reject_request_ids(net, machine, token, nonce);

    let order = Order::new(net, machine, token, &net.admin, PRICE);
    let (_, ticket) = admit(net, &order);
    let won = deliver(net, &order, &ticket);
    claim(net, order.receipt, token, &won, false);
    reject_close(net, &order);
}

pub fn upgrade_rehearsal(net: &Localnet) {
    use std::{process::Command, time::Instant};

    fn phase(name: &str, began: Instant) {
        println!(
            "{}",
            json!({"phase":name,"milliseconds":began.elapsed().as_millis()})
        );
    }

    fn upgrade(stage: &str) {
        let status = Command::new("bun")
            .current_dir(Localnet::root())
            .args(["--env-file=/dev/null", "tests/e2e/upgrade-gacha.ts", stage])
            .status()
            .unwrap();
        assert!(status.success(), "localnet loader stage {stage}");
    }

    initialize(net, false);
    seed(net);
    let token = mint(net, spl_token_interface::ID, false);
    let machine = create_machine(net, 93, token, PRICE, 256);
    register_asset(net, machine, 0, 0);
    register_asset(net, machine, 1, 1);
    register_asset(net, machine, 0, 2);
    let mut policy = net.read::<Machine>(machine, "confirmed").policy;
    policy.buyback_bps = 0;
    let configured = net.send(
        &net.admin,
        &[],
        &[
            update_machine(net, machine, policy, false),
            configuration(pool(), net.admin(), KEY.public_key().0),
            configuration(machine, net.admin(), KEY.public_key().0),
        ],
    );
    net.success(&configured.signature, "finalized");
    upgrade("recover-partial");
    // Stop an upload, fail to recover with the wrong key, recover, and write again. The second upload is
    // stopped too, and stage-normal finishes it with the same command.
    upgrade("interrupt-normal");
    upgrade("recover-normal");
    upgrade("interrupt-normal");
    upgrade("stage-normal");

    let expiry = chain_time(net, "confirmed") + 20;
    let prior_order = Order::with_prefix(net, machine, token, &net.admin, PRICE, expiry, -1);
    let fixed = Order::with_expiry(net, pool(), Currency::Sol, &net.admin, PRICE, expiry);
    let weighted_request = net.submit(&net.buyer, &[], &prior_order.request);
    let fixed_request = net.submit(&net.buyer, &[], &fixed.request);
    let mut began = Instant::now();
    let weighted_tx = net.success(&weighted_request, "confirmed");
    let fixed_tx = net.success(&fixed_request, "confirmed");
    let fixed_ticket: Ticket = net.read(fixed.receipt, "confirmed");
    let weighted_ticket: Ticket = net.read(prior_order.receipt, "confirmed");
    assert!(
        fixed_ticket.state == TicketState::Pending && weighted_ticket.state == TicketState::Pending
    );
    fixed_tx.report(
        "pending fixed before upgrade",
        json!({"deadline":fixed_ticket.deadline_slot}),
    );
    weighted_tx.report(
        "pending pre-update before upgrade",
        json!({"deadline":weighted_ticket.deadline_slot}),
    );
    phase(
        "stop accepting purchases and confirm pending fixtures",
        began,
    );
    began = Instant::now();
    // Wait for the last issued short quote in this rehearsal. Pending purchases remain for the upgrade test.
    eventually("old quote expiry", || {
        (chain_time(net, "confirmed") > expiry).then_some(())
    });
    phase("wait for old quotes to expire", began);
    began = Instant::now();
    upgrade("apply-normal");
    phase("upgrade with the staged buffer", began);

    began = Instant::now();
    // The weighted pool has a longer deadline so the pre-update draw can still be delivered.
    let prior_win = deliver(net, &prior_order, &weighted_ticket);
    let prior_proof = prior_order.capture_proof(net, &weighted_tx.signature);
    claim(net, prior_order.receipt, token, &prior_win, false);
    let fixed_refund = fixed.refund(net, &fixed_ticket, false);
    let fixed_proof = fixed.capture_proof(net, &fixed_tx.signature);
    claim(net, fixed.receipt, Currency::Sol, &fixed_refund, true);
    phase(
        "refund, deliver and claim purchases admitted before the upgrade",
        began,
    );

    began = Instant::now();
    let trial_expiry = chain_time(net, "confirmed") + 45;
    let trial = Order::with_expiry(net, pool(), Currency::Sol, &net.admin, PRICE, trial_expiry);
    let (purchase, ticket) = admit(net, &trial);
    let won = deliver(net, &trial, &ticket);
    let won_proof = trial.capture_proof(net, &purchase.signature);
    claim(net, trial.receipt, Currency::Sol, &won, false);
    phase("trial fixed SOL purchase, win and claim", began);
    began = Instant::now();
    let expiry = chain_time(net, "confirmed") + 45;
    let trial_refund = Order::with_expiry(net, pool(), Currency::Sol, &net.admin, PRICE, expiry);
    let (purchase, ticket) = admit(net, &trial_refund);
    let outcome = trial_refund.refund(net, &ticket, false);
    let refunded_proof = trial_refund.capture_proof(net, &purchase.signature);
    assert!(outcome.slot >= ticket.deadline_slot);
    phase("trial fixed SOL refund", began);

    began = Instant::now();
    fixed.close(net, &net.admin, &fixed_proof, false, false);
    prior_order.close(net, &net.admin, &prior_proof, true, false);
    // The old build admitted this negative ID. Its ticket is gone, and the ID stays unusable.
    reject_request_ids(net, machine, token, prior_order.nonce);
    trial.close(net, &net.admin, &won_proof, false, false);
    let drain = solana_system_interface::instruction::transfer(
        &net.buyer(),
        &net.admin(),
        Currency::Sol.balance(net, net.buyer(), "confirmed"),
    );
    let drained = net.send(&net.admin, &[&net.buyer], &[drain]);
    net.success(&drained.signature, "finalized");
    trial_refund.close(net, &net.admin, &refunded_proof, true, true);
    phase("confirm closed accounts and restore proofs", began);

    began = Instant::now();
    let fund =
        solana_system_interface::instruction::transfer(&net.admin(), &net.buyer(), 100_000_000);
    net.send(&net.admin, &[], &[fund]);
    let open_refund = Order::new(net, pool(), Currency::Sol, &net.admin, PRICE);
    let refund_tx = net.send(&net.buyer, &[], &open_refund.request);
    phase("resume purchases on the normal ELF", began);

    upgrade("stage-recovery");
    let open_win = Order::new(net, machine, token, &net.admin, PRICE);
    let win_tx = net.send(&net.buyer, &[], &open_win.request);
    let r = net.read::<Ticket>(open_refund.receipt, "confirmed");
    let w = net.read::<Ticket>(open_win.receipt, "confirmed");
    assert!(r.state == TicketState::Pending && w.state == TicketState::Pending);
    refund_tx.report(
        "pending fixed before recovery",
        json!({"deadline":r.deadline_slot}),
    );
    win_tx.report(
        "pending weighted before recovery",
        json!({"deadline":w.deadline_slot}),
    );
    upgrade("apply-recovery");
    let won = deliver(net, &open_win, &w);
    claim(net, open_win.receipt, token, &won, false);
    let refunded = open_refund.refund(net, &r, false);
    claim(net, open_refund.receipt, Currency::Sol, &refunded, true);
    reject_close(net, &open_refund);
    let prior_restored = net.sdk_output(
        "ecvrf restore proof",
        json!({"receipt":prior_order.receipt.to_string(),"purchaseSignature":weighted_tx.signature}),
    );
    assert_eq!(prior_restored, prior_proof);
    reject_request_ids(net, machine, token, prior_order.nonce);
    began = Instant::now();
    let resumed = Order::new(net, pool(), Currency::Sol, &net.admin, PRICE);
    let (tx, _) = admit(net, &resumed);
    tx.report(
        "purchase resumed on recovery ELF",
        json!({"receipt":resumed.receipt.to_string()}),
    );
    phase("resume purchases on the recovery ELF", began);
}
