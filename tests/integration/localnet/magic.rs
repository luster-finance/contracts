use super::{
    ecvrf, orao,
    rpc::{eventually, integer, ix, pda, string, Localnet, Tx},
    settlement::{buyback, claim, payment},
    setup::*,
};
use anchor_lang::prelude::Pubkey;
use gacha::{
    accounts, instruction,
    machine::{Machine, Prize, Ticket, TicketState},
    magic::MagicResult,
    InventoryError, Pool,
};
use serde_json::json;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_sdk_ids::sysvar;
use std::{
    fs::{self, File},
    io::Write,
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

const PRICE: u64 = 120_000;
const ORACLE_FEE: u64 = 500_000;
const ORACLE_QUEUE_TTL: Duration = Duration::from_secs(120);

struct Oracle {
    child: Child,
    log: PathBuf,
}

impl Oracle {
    fn command(net: &Localnet, name: &str) -> Command {
        let mut command = Command::new(Localnet::root().join(".demo/vrf/oracle/debug").join(name));
        command
            .args(["--rpc-url", &net.rpc])
            .env_remove("VRF_ORACLE_HTTP_PORT")
            .env_remove("LASERSTREAM_API_KEY")
            .env_remove("LASERSTREAM_ENDPOINT");
        command
    }

    fn configure(net: &Localnet) -> Pubkey {
        let cli = |args: &[&str]| {
            let output = Self::command(net, "vrf-cli")
                .args(args)
                .env("KEYPAIR_BASE58", net.admin.to_base58_string())
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "vrf-cli {args:?}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8(output.stdout).unwrap()
        };
        let identity = net.admin().to_string();
        cli(&["initialize"]);
        let derived = cli(&["derive-pubkey"]);
        let public_key = derived
            .lines()
            .find(|line| line.contains("Derived pubkey"))
            .and_then(|line| line.split_whitespace().last())
            .unwrap();
        cli(&[
            "add-oracle",
            "--identity",
            &identity,
            "--oracle-pubkey",
            public_key,
        ]);
        cli(&[
            "initialize-oracle-queue",
            "--identity",
            &identity,
            "--index",
            "0",
        ]);
        let queue = pda(VRF, &[b"queue", net.admin().as_ref(), &[0]]);
        assert_eq!(net.account(queue, "confirmed").owner, VRF);
        queue
    }

    fn start(net: &Localnet, stage: &str) -> Self {
        let log = PathBuf::from(std::env::var_os("ANCHOR_WALLET").unwrap())
            .with_file_name(format!("oracle-{stage}.log"));
        let port = net.rpc.rsplit(':').next().unwrap().parse::<u16>().unwrap();
        let child = Self::command(net, "vrf-oracle")
            .args(["--websocket-url", &format!("ws://127.0.0.1:{}", port + 1)])
            .env("VRF_ORACLE_IDENTITY", net.admin.to_base58_string())
            .env("RUST_LOG", "info")
            .stdout(Stdio::null())
            .stderr(File::create(&log).unwrap())
            .spawn()
            .unwrap();
        let mut oracle = Self { child, log };
        eventually("official oracle websocket subscription", || {
            oracle.alive();
            oracle
                .logs()
                .contains("Update source connected successfully")
                .then_some(())
        });
        println!(
            "{}",
            json!({"case":format!("oracle {stage}"),"pid":oracle.child.id(),"confirmed_slot":net.slot()})
        );
        oracle
    }

    fn alive(&mut self) {
        assert!(
            self.child.try_wait().unwrap().is_none(),
            "official oracle exited: {}",
            self.logs()
        );
    }

    fn logs(&self) -> String {
        fs::read_to_string(&self.log).unwrap()
    }

    fn stop(mut self, net: &Localnet) {
        self.alive();
        let pid = self.child.id();
        assert!(Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .status()
            .unwrap()
            .success());
        let status = eventually("oracle to exit after SIGTERM", || {
            self.child.try_wait().unwrap()
        });
        use std::os::unix::process::ExitStatusExt;
        assert!(
            status.success() || status.signal() == Some(15),
            "{status}: {}",
            self.logs()
        );
        println!(
            "{}",
            json!({"case":"oracle stopped","pid":pid,"status":status.to_string(),"confirmed_slot":net.slot()})
        );
    }
}

impl Drop for Oracle {
    fn drop(&mut self) {
        if self.child.try_wait().is_ok_and(|status| status.is_none()) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        if std::thread::panicking() {
            if let Ok(log) = fs::read_to_string(&self.log) {
                let _ = writeln!(std::io::stderr(), "{log}");
            }
        }
    }
}

struct Order {
    pool: Pubkey,
    receipt: Pubkey,
    result: Pubkey,
    queue: Pubkey,
    currency: Currency,
    timeout: u64,
    request_id: [u8; 16],
    expires_at: i64,
    request: Vec<Instruction>,
}

impl Order {
    fn prepare(
        net: &Localnet,
        pool_key: Pubkey,
        queue: Pubkey,
        currency: Currency,
        signer: &Keypair,
    ) -> Self {
        let fixed = pool_key == pool();
        let id = request_id();
        let receipt = ticket(pool_key, net.buyer(), id);
        let result = magic_result(receipt);
        if currency.program().is_some() {
            currency.create_ata(net, receipt);
        }
        let (root, version, timeout, mint, decimals, price, previous_result) = if fixed {
            let inventory: Pool = net.read(pool_key, "confirmed");
            let previous = inventory.queue[usize::from(inventory.settled)..]
                .last()
                .copied()
                .map(magic_result);
            (inventory.root, 0, 96, Pubkey::default(), 0, 0, previous)
        } else {
            let machine: Machine = net.read(pool_key, "confirmed");
            (
                [0; 32],
                machine.version,
                machine.policy.timeout_slots,
                machine.currency_mint,
                machine.decimals,
                machine.price,
                None,
            )
        };
        let seed = digest(&[
            b"luster/magic-request",
            pool_key.as_ref(),
            receipt.as_ref(),
            queue.as_ref(),
            net.treasury.as_ref(),
            &root,
            &version.to_le_bytes(),
            &timeout.to_le_bytes(),
            mint.as_ref(),
            &[decimals],
            &price.to_le_bytes(),
        ]);
        let fields = quote(
            net,
            currency,
            PRICE,
            receipt,
            seed[..16].try_into().unwrap(),
        );
        let quote = fields.encode();
        let request = vec![
            signed(signer, &quote),
            ix(
                DRAW,
                accounts::RequestMagic {
                    buyer: net.buyer(),
                    receipt,
                    randomness: result,
                    oracle_queue: queue,
                    instructions: INSTRUCTIONS,
                    inventory: fixed.then_some(pool_key),
                    config: fixed.then_some(config()),
                    machine: (!fixed).then_some(pool_key),
                    payment_mint: currency.program().map(|_| currency.mint()),
                    buyer_token: currency.ata(net.buyer()),
                    escrow_token: currency.ata(receipt),
                    token_program: currency.program(),
                    previous_result,
                    program_identity: pda(DRAW, &[b"identity"]),
                    vrf_program: VRF,
                    slot_hashes: sysvar::slot_hashes::ID,
                    system_program: SYSTEM,
                },
                instruction::RequestMagic {
                    pool_key,
                    request_id: id,
                    quote,
                },
            ),
        ];
        Self {
            pool: pool_key,
            receipt,
            result,
            queue,
            currency,
            timeout,
            request_id: id,
            expires_at: fields.expires_at,
            request,
        }
    }

    fn submit(&self, net: &Localnet) -> Tx {
        let built = net.sdk("magic purchase", self.sdk_fields(net), &self.request);
        net.send(&net.buyer, &[], &built)
    }

    fn sdk_fields(&self, net: &Localnet) -> serde_json::Value {
        json!({"pool":self.pool.to_string(),"buyer":net.buyer().to_string(),"queue":self.queue.to_string(),
            "mint":self.currency.mint().to_string(),"tokenProgram":self.currency.program().map(|id|id.to_string()),
            "requestId":self.request_id,"amount":PRICE,"expiresAt":self.expires_at})
    }

    fn watched(&self, net: &Localnet) -> Vec<Pubkey> {
        let mut addresses = vec![
            net.buyer(),
            net.treasury,
            self.pool,
            self.receipt,
            self.result,
            self.queue,
        ];
        addresses.extend(
            [net.buyer(), net.treasury, self.receipt]
                .into_iter()
                .filter_map(|owner| self.currency.ata(owner)),
        );
        addresses
    }

    fn verify_purchase(&self, net: &Localnet, tx: &Tx) -> Ticket {
        let tx = net.success(&tx.signature, "finalized");
        let t: Ticket = net.read(self.receipt, "finalized");
        let r: MagicResult = net.read(self.result, "finalized");
        assert_eq!(
            (t.buyer, t.pool, t.payment_mint, t.randomness, t.treasury),
            (
                net.buyer(),
                self.pool,
                self.currency.mint(),
                self.result,
                net.treasury
            )
        );
        assert_eq!((t.amount, t.deadline_slot), (PRICE, tx.slot + self.timeout));
        assert_eq!(
            (r.receipt, r.queue, r.seed, r.deadline_slot),
            (self.receipt, self.queue, t.seed, t.deadline_slot)
        );
        let receipt_rent = net.rent(net.account(self.receipt, "finalized").data.len());
        let result_rent = net.rent(net.account(self.result, "finalized").data.len());
        let sol_principal = if self.currency.program().is_none() {
            PRICE
        } else {
            0
        };
        assert_eq!(tx.sol_delta(self.queue), ORACLE_FEE as i64);
        assert_eq!(
            tx.sol_delta(self.receipt),
            (receipt_rent + sol_principal) as i64
        );
        assert_eq!(tx.sol_delta(self.result), result_rent as i64);
        assert_eq!(
            -tx.sol_delta(net.buyer()),
            (integer(&tx.meta["fee"]) + ORACLE_FEE + receipt_rent + result_rent + sol_principal)
                as i64
        );
        if self.currency.program().is_some() {
            assert_eq!(self.currency.balance(net, self.receipt, "finalized"), PRICE);
            assert_eq!(
                token_delta(&tx, self.currency.ata(net.buyer()).unwrap()),
                -(PRICE as i64)
            );
            assert_eq!(
                token_delta(&tx, self.currency.ata(self.receipt).unwrap()),
                PRICE as i64
            );
        }
        let draw = net.snapshot(&format!("/draws/{}", self.receipt), tx.slot, |d| {
            d["requestSlot"] == tx.slot
        });
        assert_eq!(draw["requestSlot"], tx.slot);
        assert_eq!(draw["payment"], payment(self.currency, PRICE));
        assert_eq!(draw["buyer"], net.buyer().to_string());
        assert_eq!(draw["randomness"], self.result.to_string());
        assert_eq!(draw["provider"], "magicblock");
        assert_eq!(draw["replayRule"], "magicblock-1");
        assert_eq!(draw["deadlineSlot"], t.deadline_slot.to_string());
        tx.report("MagicBlock purchase", json!({"receipt":self.receipt.to_string(),"pool":self.pool.to_string(),
            "buyer":net.buyer().to_string(),"mint":self.currency.mint().to_string(),"principal":PRICE,"oracle_fee":ORACLE_FEE,"queue":self.queue.to_string(),"result":self.result.to_string(),
            "receipt_rent":receipt_rent,"result_rent":result_rent,"deadline_slot":t.deadline_slot,
        }));
        t
    }

    fn callback(
        &self,
        net: &Localnet,
        oracle: &mut Oracle,
        purchase: &Tx,
        accepted: bool,
    ) -> (MagicResult, Tx) {
        let vrf_success = format!("Program {VRF} success");
        let tx = eventually(
            &format!("finalized official callback for {}", self.receipt),
            || {
                oracle.alive();
                let signatures = net.call(
                    "getSignaturesForAddress",
                    json!([self.result.to_string(),{"limit":15,"commitment":"finalized"}]),
                );
                for row in signatures.as_array().unwrap() {
                    if !row["err"].is_null() || row["signature"] == purchase.signature {
                        continue;
                    }
                    let sig = string(&row["signature"]);
                    if let Some(tx) = net.lookup_transaction(sig, "finalized") {
                        let logs = tx.meta["logMessages"].as_array().unwrap();
                        if logs
                            .iter()
                            .any(|log| log == "Program log: Instruction: RecordMagic")
                        {
                            assert!(logs.iter().any(|log| log == &vrf_success));
                            return Some(tx);
                        }
                    }
                }
                None
            },
        );
        let result: MagicResult = net.read(self.result, "finalized");
        assert_eq!(tx.sol_delta(self.queue), -(ORACLE_FEE as i64));
        assert_eq!(result.accepted_slot, accepted.then_some(tx.slot));
        assert_eq!(tx.slot < result.deadline_slot, accepted);
        if accepted {
            let draw = net.snapshot(&format!("/draws/{}", self.receipt), tx.slot, |d| {
                d["status"] == "fulfilled"
            });
            assert_eq!(draw["signature"], tx.signature);
            assert_eq!(draw["updatedSlot"], tx.slot);
            assert_eq!(
                draw["output"],
                result.output.map(|b| format!("{b:02x}")).concat()
            );
        }
        tx.report(
            "official MagicBlock callback",
            json!({"receipt":self.receipt.to_string(),
            "accepted":accepted,"deadline_slot":result.deadline_slot,"oracle_fee_paid":ORACLE_FEE,"queue":self.queue.to_string()}),
        );
        (result, tx)
    }

    fn refund_ix(&self) -> Instruction {
        let fixed = self.pool == pool();
        ix(
            DRAW,
            accounts::RefundMagic {
                receipt: self.receipt,
                randomness: self.result,
                inventory: fixed.then_some(self.pool),
                machine: (!fixed).then_some(self.pool),
            },
            instruction::RefundMagic {},
        )
    }

    fn reject_refund(&self, net: &Localnet) -> Tx {
        net.reject(
            &net.admin,
            &[],
            &[self.refund_ix()],
            1,
            InventoryError::InvalidState.into(),
            &self.watched(net),
        )
    }

    fn refund(&self, net: &Localnet) -> Tx {
        let built = net.sdk(
            "magic refund",
            json!({"pool":self.pool.to_string(),"receipt":self.receipt.to_string()}),
            &[self.refund_ix()],
        );
        net.send(&net.admin, &[], &built)
    }

    fn verify_refund(&self, net: &Localnet, tx: &Tx) {
        let tx = net.success(&tx.signature, "finalized");
        let t: Ticket = net.read(self.receipt, "finalized");
        assert!(t.state == TicketState::Refunded);
        assert!(tx.slot >= t.deadline_slot);
        let rejected = self.reject_refund(net);
        let rejected = net.transaction(&rejected.signature, "finalized");
        tx.report("MagicBlock refund marked",json!({"receipt":self.receipt.to_string(),"deadline_slot":t.deadline_slot,
            "rejected_replay":rejected.signature,"rejected_replay_slot":rejected.slot,"replay_error":rejected.meta["err"]}));
    }

    fn settle(&self, net: &Localnet, result: &MagicResult) -> Tx {
        let ticket: Ticket = net.read(self.receipt, "confirmed");
        let fixed = self.pool == pool();
        let (instruction, asset, remaining, closed, selected_fixed) = if fixed {
            let inventory: Pool = net.read(self.pool, "confirmed");
            assert_eq!(
                inventory.queue[usize::from(inventory.settled)],
                self.receipt
            );
            let serial = fixed_selection(&result.output, inventory.available);
            let asset = coin(serial);
            (
                ix(
                    DRAW,
                    accounts::SettleMagic {
                        payer: net.admin(),
                        pool: self.pool,
                        receipt: self.receipt,
                        randomness: self.result,
                        buyer: net.buyer(),
                        asset,
                        core_program: CORE,
                        collection: collection(),
                        system_program: SYSTEM,
                    },
                    instruction::SettleMagic {},
                ),
                asset,
                inventory.available.count_ones() - 1,
                None,
                Some((serial, inventory.available)),
            )
        } else {
            let machine: Machine = net.read(self.pool, "confirmed");
            assert_eq!(machine.pending, Some(self.receipt));
            let (tier, position) =
                weighted_selection(&result.output, ticket.weights, ticket.available_before);
            let registry = prize(self.pool, tier, position);
            let saved: Prize = net.read(registry, "confirmed");
            (
                ix(
                    DRAW,
                    accounts::FulfillMagicTicket {
                        payer: net.admin(),
                        pool: self.pool,
                        receipt: self.receipt,
                        randomness: self.result,
                        buyer: net.buyer(),
                        prize: registry,
                        rent_payer: saved.rent_payer,
                        core: core(saved.asset),
                        system_program: SYSTEM,
                    },
                    instruction::FulfillMagicTicket {},
                ),
                saved.asset,
                machine.remaining.iter().map(|&n| u32::from(n)).sum::<u32>() - 1,
                Some(registry),
                None,
            )
        };
        assert_eq!(net.owner(asset, "confirmed"), self.pool);
        let built = net.sdk(if fixed { "fixed settlement" } else { "weighted magic delivery" },
            json!({"payer":net.admin().to_string(),"receipt":self.receipt.to_string(),"asset":asset.to_string(),"serial":selected_fixed.map(|(serial, _)| serial)}),
            std::slice::from_ref(&instruction));
        let tx = net.send(&net.admin, &[], &built);
        let tx = net.success(&tx.signature, "finalized");
        let written: Ticket = net.read(self.receipt, "finalized");
        assert_eq!(written.asset, asset);
        assert!(written.state == TicketState::Won);
        assert_eq!(net.owner(asset, "finalized"), net.buyer());
        if let Some((serial, before)) = selected_fixed {
            let pool: Pool = net.read(self.pool, "finalized");
            assert_eq!(written.position, serial);
            assert_eq!(pool.available, before & !(1 << (serial - 1)));
            assert_eq!(
                net.read::<MagicResult>(self.result, "finalized")
                    .selection_inventory,
                Some(before)
            );
        } else {
            let pool: Machine = net.read(self.pool, "finalized");
            assert_eq!(pool.pending, None);
            assert_eq!(
                pool.available[written.tier as usize] & (1 << written.position),
                0
            );
            assert_eq!(net.accounts(&[closed.unwrap()], "finalized"), vec![None]);
        }
        let draw = net.snapshot(&format!("/draws/{}", self.receipt), tx.slot, |d| {
            d["status"] == "settled"
        });
        assert_eq!(draw["signature"], tx.signature);
        assert_eq!(draw["asset"], asset.to_string());
        assert_eq!(draw["updatedSlot"], tx.slot);
        assert_eq!(draw["buyer"], net.buyer().to_string());
        let pool_view = net.snapshot(&format!("/pools/{}", self.pool), tx.slot, |p| {
            p["remaining"] == remaining
        });
        assert_eq!(pool_view["remaining"], remaining);
        let mut watched = self.watched(net);
        watched.push(asset);
        watched.extend(closed);
        let code = if fixed {
            InventoryError::WaitForHead.into()
        } else {
            anchor_lang::error::ErrorCode::AccountNotInitialized.into()
        };
        let rejected = net.reject(&net.admin, &[], &[instruction], 1, code, &watched);
        let failed = net.transaction(&rejected.signature, "finalized");
        tx.report("MagicBlock prize delivery",json!({"receipt":self.receipt.to_string(),"asset":asset.to_string(),
            "owner":net.buyer().to_string(),"registry":closed.map(|p|p.to_string()),"remaining":remaining,"rejected_replay":failed.signature,"rejected_replay_slot":failed.slot}));
        tx
    }
}

fn token_delta(tx: &Tx, address: Pubkey) -> i64 {
    let index = tx.keys.iter().position(|&key| key == address).unwrap();
    let amount = |field| {
        tx.meta[field]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["accountIndex"] == index)
            .map(|entry| {
                string(&entry["uiTokenAmount"]["amount"])
                    .parse::<i64>()
                    .unwrap()
            })
            .unwrap()
    };
    amount("postTokenBalances") - amount("preTokenBalances")
}

pub fn run(net: &Localnet) {
    initialize(net, false);
    let token = mint(net, spl_token_interface::ID, false);
    let token22 = mint(net, spl_token_2022_interface::ID, false);
    let machine = create_machine(net, 91, token, PRICE, 87);
    token.mint_to(net, machine, 50_000);
    let assets = [
        register_asset(net, machine, 0, 0),
        register_asset(net, machine, 1, 1),
    ];
    seed(net);
    let queue = Oracle::configure(net);
    let wrong_signer = Order::prepare(net, pool(), queue, Currency::Sol, &net.buyer);
    let orao_oracle = orao::Oracle::initialize(net);
    let blocked = Order::prepare(net, pool(), queue, Currency::Sol, &net.admin);
    net.sdk("magic purchase", blocked.sdk_fields(net), &blocked.request);
    let head = orao_oracle.reserve_fixed(net, request_id(), Currency::Sol, None);
    net.sdk("magic rejects pending ORAO", blocked.sdk_fields(net), &[]);
    orao_oracle.fulfill_fixed(net, head);
    let rejection = net.reject(
        &net.admin,
        &[&net.buyer],
        &blocked.request,
        2,
        InventoryError::WaitForHead.into(),
        &blocked.watched(net),
    );
    let rejection = net.transaction(&rejection.signature, "finalized");
    rejection.report(
        "MagicBlock purchase blocked by old ORAO head",
        json!({"head":head.to_string(),"error":rejection.meta["err"]}),
    );
    orao_oracle.settle_fixed(net, head);
    net.reject(
        &net.admin,
        &[&net.buyer],
        &wrong_signer.request,
        2,
        payments::DrawError::WrongQuoteSigner.into(),
        &wrong_signer.watched(net),
    );

    let mut oracle = Oracle::start(net, "start");
    let fixed = Order::prepare(net, pool(), queue, Currency::Sol, &net.admin);
    let weighted = Order::prepare(net, machine, queue, token, &net.admin);
    let fixed_request = fixed.submit(net);
    let weighted_request = weighted.submit(net);
    let f_ticket = fixed.verify_purchase(net, &fixed_request);
    let w_ticket = weighted.verify_purchase(net, &weighted_request);
    let (fixed_result, _) = fixed.callback(net, &mut oracle, &fixed_request, true);
    let (weighted_result, _) = weighted.callback(net, &mut oracle, &weighted_request, true);
    orao::upgrade_from(
        net,
        ".demo/vrf/pr20/gacha.so",
        &[
            pool(),
            machine,
            fixed.receipt,
            fixed.result,
            weighted.receipt,
            weighted.result,
        ],
    );
    net.wait_slot(f_ticket.deadline_slot.max(w_ticket.deadline_slot));
    fixed.reject_refund(net);
    weighted.reject_refund(net);
    let fixed_delivery = fixed.settle(net, &fixed_result);
    let weighted_delivery = weighted.settle(net, &weighted_result);
    check_drain(&[], &[fixed.receipt, weighted.receipt], false);
    claim(net, fixed.receipt, fixed.currency, &fixed_delivery, false);
    let paid_win = claim(
        net,
        weighted.receipt,
        weighted.currency,
        &weighted_delivery,
        false,
    );
    oracle.stop(net);

    let available: Pool = net.read(pool(), "finalized");
    let weighted_before: Machine = net.read(machine, "finalized");
    let head = Order::prepare(net, pool(), queue, token22, &net.admin);
    let outage_started = Instant::now();
    let check_early_refund = |order: &Order| {
        let ticket: Ticket = net.read(order.receipt, "confirmed");
        assert!(ticket.state == TicketState::Pending);
        assert_eq!(
            net.read::<MagicResult>(order.result, "confirmed")
                .accepted_slot,
            None
        );
        let rejected = order.reject_refund(net);
        assert!(rejected.slot < ticket.deadline_slot);
        ticket.deadline_slot
    };
    let head_request = head.submit(net);
    let head_deadline = check_early_refund(&head);
    let later = Order::prepare(net, pool(), queue, Currency::Sol, &net.admin);
    let later_request = later.submit(net);
    let later_deadline = check_early_refund(&later);
    let stalled_machine = Order::prepare(net, machine, queue, token22, &net.admin);
    let stalled_request = stalled_machine.submit(net);
    let weighted_deadline = check_early_refund(&stalled_machine);
    let stalled = [
        (&head, &head_request),
        (&later, &later_request),
        (&stalled_machine, &stalled_request),
    ];
    assert_eq!(
        net.read::<Pool>(pool(), "confirmed").queue[available.queue.len()..],
        [head.receipt, later.receipt]
    );
    assert_eq!(
        net.read::<Machine>(machine, "confirmed").pending,
        Some(stalled_machine.receipt)
    );
    net.wait_slot(head_deadline.max(later_deadline).max(weighted_deadline));
    let later_refund = later.refund(net);
    let weighted_refund = stalled_machine.refund(net);
    let keys: Vec<_> = stalled
        .iter()
        .flat_map(|(order, _)| [order.receipt, order.result])
        .collect();
    let terminal = net.accounts(&keys, "confirmed");
    let mut oracle = Oracle::start(net, "restart");
    assert!(
        outage_started.elapsed() < ORACLE_QUEUE_TTL,
        "official request queue retention expired before oracle restart"
    );
    for ((order, request), refund) in
        stalled
            .into_iter()
            .zip([None, Some(&later_refund), Some(&weighted_refund)])
    {
        order.verify_purchase(net, request);
        let (_, callback) = order.callback(net, &mut oracle, request, false);
        let row = net.snapshot(&format!("/draws/{}", order.receipt), callback.slot, |_| {
            true
        });
        if let Some(refund) = refund {
            assert_eq!(row["status"], "refunded");
            assert_eq!(row["signature"], refund.signature);
            assert_eq!(row["updatedSlot"], refund.slot);
        } else {
            assert_eq!(row["status"], "pending");
            assert_eq!(row["signature"], request.signature);
        }
        assert!(row["output"].is_null());
    }
    assert_eq!(net.accounts(&keys, "finalized"), terminal);
    for (order, refund) in [
        (&later, &later_refund),
        (&stalled_machine, &weighted_refund),
    ] {
        order.verify_refund(net, refund);
        claim(net, order.receipt, order.currency, refund, true);
    }
    let new = Order::prepare(net, pool(), queue, Currency::Sol, &net.admin);
    let new_request = new.submit(net);
    new.verify_purchase(net, &new_request);
    let (result, _) = new.callback(net, &mut oracle, &new_request, true);
    net.sdk(
        "fixed settlement",
        json!({"payer":net.admin().to_string()}),
        &[],
    );
    let serial = fixed_selection(&result.output, available.available);
    let blocked = ix(
        DRAW,
        accounts::SettleMagic {
            payer: net.admin(),
            pool: pool(),
            receipt: new.receipt,
            randomness: new.result,
            buyer: net.buyer(),
            asset: coin(serial),
            core_program: CORE,
            collection: collection(),
            system_program: SYSTEM,
        },
        instruction::SettleMagic {},
    );
    net.reject(
        &net.admin,
        &[],
        &[blocked],
        1,
        InventoryError::WaitForHead.into(),
        &new.watched(net),
    );
    let paid_orao = orao_oracle.reserve_fixed(net, request_id(), Currency::Sol, Some(PRICE));
    close_fixed_oracle_requests(
        net,
        &[
            head.receipt,
            head.result,
            new.receipt,
            new.result,
            paid_orao,
        ],
    );
    let head_refund = head.refund(net);
    head.verify_refund(net, &head_refund);
    claim(net, head.receipt, head.currency, &head_refund, true);
    let after: Pool = net.read(pool(), "finalized");
    assert_eq!(after.available, available.available);
    assert_eq!(
        after.queue,
        [available.queue, vec![new.receipt, paid_orao]].concat()
    );
    let after_machine: Machine = net.read(machine, "finalized");
    assert_eq!(after_machine.available, weighted_before.available);
    assert_eq!(after_machine.pending, None);
    let winning: Ticket = net.read(weighted.receipt, "finalized");
    for asset in assets {
        assert_eq!(
            net.owner(asset, "finalized"),
            if asset == winning.asset {
                net.buyer()
            } else {
                machine
            }
        );
    }
    for (pool, refunded, remaining) in [(pool(), 2, 98), (machine, 1, 1)] {
        let indexed = net.snapshot(&format!("/pools/{pool}"), 0, |p| p["refunded"] == refunded);
        assert_eq!(indexed["remaining"], remaining);
        assert_eq!(indexed["open"], true);
    }
    let delivered = new.settle(net, &result);
    claim(net, new.receipt, new.currency, &delivered, false);
    orao_oracle.fulfill_fixed(net, paid_orao);
    orao_oracle.settle_fixed(net, paid_orao);
    let delivered: Ticket = net.read(weighted.receipt, "finalized");
    buyback(
        net,
        weighted.receipt,
        token,
        paid_win,
        delivered.position,
        50_000,
    );
    check_drain(&[], &[], true);
    oracle.stop(net);
    reject_closed_fixed_requests(net, &orao_oracle, queue);
    let weighted = Order::prepare(net, machine, queue, token, &net.admin);
    let request = weighted.submit(net);
    weighted.verify_purchase(net, &request);
    net.send(&net.admin, &[], &[ecvrf::fixed_configuration(net.admin())]);
    ecvrf::purchase_fixed(net);
    println!("E2E PASS magicblock_purchases_outage_recovery_and_buyback: 7 purchases, 6 official callbacks, 3 deliveries, 3 refunds, 1 buyback, fixed oracle closure with pending MagicBlock and paid ORAO tickets");
}

fn close_fixed_oracle_requests(net: &Localnet, pending: &[Pubkey]) {
    let close = ix(
        DRAW,
        accounts::CloseFixedOracleRequests {
            admin: net.admin(),
            pool: pool(),
            system_program: SYSTEM,
        },
        instruction::CloseFixedOracleRequests {},
    );
    let built = net.sdk(
        "close fixed oracle requests",
        json!({"admin":net.admin().to_string()}),
        &[close],
    );
    let tickets = net.accounts(pending, "finalized");
    let before = net.account(pool(), "finalized").data;
    let tx = net.send(&net.admin, &[], &built);
    let tx = net.success(&tx.signature, "finalized");
    let after = net.account(pool(), "finalized").data;
    assert_eq!(
        (&after[..before.len()], &after[before.len()..]),
        (&before[..], &[1][..])
    );
    assert_eq!(
        tx.sol_delta(pool()),
        (net.rent(after.len()) - net.rent(before.len())) as i64
    );
    assert_eq!(net.accounts(pending, "finalized"), tickets);
    tx.report(
        "fixed ORAO and MagicBlock admission closed",
        json!({"pool":pool().to_string()}),
    );
}

/// Valid purchases on a drained queue, so the closure is the only reason to reject them.
fn reject_closed_fixed_requests(net: &Localnet, oracle: &orao::Oracle, queue: Pubkey) {
    let paused = InventoryError::Paused.into();
    for paid in [false, true] {
        let id = request_id();
        let fields = paid.then(|| quote(net, Currency::Sol, PRICE, net.treasury, id));
        let (receipt, randomness, request) = oracle.prepare_fixed(net, id, Currency::Sol, fields);
        net.reject(
            &net.admin,
            &[&net.buyer],
            &request,
            request.len() as u8,
            paused,
            &[pool(), receipt, randomness, net.buyer(), net.treasury],
        );
    }
    let order = Order::prepare(net, pool(), queue, Currency::Sol, &net.admin);
    let request = net.sdk("magic purchase", order.sdk_fields(net), &order.request);
    net.reject(
        &net.admin,
        &[&net.buyer],
        &request,
        2,
        paused,
        &order.watched(net),
    );
}

fn check_drain(fixed: &[Pubkey], tickets: &[Pubkey], drained: bool) {
    let result = Command::new("bun")
        .arg("scripts/check-magic-drain.ts")
        .current_dir(Localnet::root())
        .output()
        .unwrap();
    assert_eq!(
        result.status.success(),
        drained,
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let state: serde_json::Value = serde_json::from_slice(&result.stdout).unwrap();
    let compare = |field: &str, keys: &[Pubkey]| {
        let mut actual: Vec<_> = state[field]
            .as_array()
            .unwrap()
            .iter()
            .map(string)
            .map(str::to_owned)
            .collect();
        let mut expected: Vec<_> = keys.iter().map(ToString::to_string).collect();
        actual.sort();
        expected.sort();
        assert_eq!(actual, expected, "{field}");
    };
    compare("fixedReservations", fixed);
    compare("pendingOrUnclaimedMagicTickets", tickets);
}
