use super::{
    rpc::{integer, ix, pda, Localnet, Tx},
    setup::*,
};
use anchor_lang::{
    prelude::Pubkey, solana_program::bpf_loader_upgradeable::get_program_data_address,
    AccountDeserialize,
};
use gacha::{accounts, instruction, InventoryError, Pool, Receipt};
use orao_solana_vrf::{state::RandomnessV2, CONFIG_ACCOUNT_SEED, ID, RANDOMNESS_ACCOUNT_SEED};
use serde_json::json;
use solana_instruction::Instruction;
use solana_keypair::{write_keypair_file, Keypair};
use solana_signer::Signer;
use std::{fs, process::Command};

pub struct Oracle {
    signer: Keypair,
    pub network: Pubkey,
}

pub const FEE: u64 = 300_000;
const AMOUNT: u64 = 2_500_000;

impl Oracle {
    pub fn initialize(net: &Localnet) -> Self {
        let signer = Keypair::new();
        let network = pda(ID, &[CONFIG_ACCOUNT_SEED]);
        net.send(
            &net.admin,
            &[],
            &[ix(
                ID,
                orao_solana_vrf::accounts::InitNetwork {
                    payer: net.admin(),
                    network_state: network,
                    treasury: net.treasury,
                    system_program: SYSTEM,
                },
                orao_solana_vrf::instruction::InitNetwork {
                    fee: FEE,
                    config_authority: net.admin(),
                    fulfillment_authorities: vec![signer.pubkey()],
                    token_fee_config: None,
                },
            )],
        );
        Self { signer, network }
    }

    pub fn randomness(&self, seed: &[u8; 32]) -> Pubkey {
        pda(ID, &[RANDOMNESS_ACCOUNT_SEED, seed])
    }

    pub fn fulfill(&self, net: &Localnet, seed: [u8; 32], randomness: Pubkey) -> Tx {
        assert_eq!(self.randomness(&seed), randomness);
        net.send(
            &net.admin,
            &[],
            &[
                signed(&self.signer, &seed),
                ix(
                    ID,
                    orao_solana_vrf::accounts::FulfillV2 {
                        payer: net.admin(),
                        instruction_acc: INSTRUCTIONS,
                        network_state: self.network,
                        request: randomness,
                        client: net.buyer(),
                        system_program: SYSTEM,
                    },
                    orao_solana_vrf::instruction::FulfillV2 {},
                ),
            ],
        )
    }

    pub fn output(&self, net: &Localnet, address: Pubkey, commitment: &str) -> [u8; 64] {
        let account = net.account(address, commitment);
        assert_eq!(account.owner, ID);
        let random = RandomnessV2::try_deserialize(&mut account.data.as_slice()).unwrap();
        let output = random.fulfilled().unwrap();
        assert_eq!(output.client, net.buyer());
        assert_eq!(self.randomness(&output.seed), address);
        output.randomness
    }

    pub fn prepare_fixed(
        &self,
        net: &Localnet,
        id: [u8; 16],
        currency: Currency,
        fields: Option<Quote>,
    ) -> (Pubkey, Pubkey, Vec<Instruction>) {
        let address = pda(DRAW, &[b"request", net.buyer().as_ref(), &id]);
        let pool = pool();
        let state: Pool = net.read(pool, "confirmed");
        let randomness = self.randomness(&digest(&[
            b"luster-inventory/request",
            &state.root,
            address.as_ref(),
        ]));
        let quote = fields.map(Quote::encode);
        let mut instructions: Vec<_> = quote
            .as_ref()
            .map(|bytes| signed(&net.admin, bytes))
            .into_iter()
            .collect();
        instructions.push(ix(
            DRAW,
            accounts::Request {
                buyer: net.buyer(),
                pool,
                receipt: address,
                randomness,
                network: self.network,
                oracle_treasury: net.treasury,
                vrf_program: ID,
                instructions: INSTRUCTIONS,
                system_program: SYSTEM,
                config: fields.map(|_| config()),
                payment_treasury: fields.map(|_| net.treasury),
                payment_mint: currency.program().map(|_| currency.mint()),
                buyer_token: currency.ata(net.buyer()),
                treasury_token: currency.ata(net.treasury),
                token_program: currency.program(),
            },
            instruction::Request {
                request_id: id,
                quote,
            },
        ));
        (address, randomness, instructions)
    }

    pub fn reserve_fixed(
        &self,
        net: &Localnet,
        id: [u8; 16],
        currency: Currency,
        amount: Option<u64>,
    ) -> Pubkey {
        let fields = amount.map(|amount| quote(net, currency, amount, net.treasury, id));
        let (receipt, randomness, instructions) = self.prepare_fixed(net, id, currency, fields);
        let instructions = sdk_purchase(net, id, currency, fields, &instructions);
        let before = currency.balance(net, net.treasury, "confirmed");
        let buyer_before = currency.balance(net, net.buyer(), "confirmed");
        let tx = net.send(&net.buyer, &[], &instructions);
        let t: Receipt = net.read(receipt, "confirmed");
        assert_eq!(
            (t.buyer, t.randomness, t.request_id, t.amount),
            (net.buyer(), randomness, id, amount.unwrap_or(0))
        );
        let sol_principal = if currency.program().is_none() {
            amount.unwrap_or(0)
        } else {
            0
        };
        assert_eq!(tx.sol_delta(net.treasury), (FEE + sol_principal) as i64);
        let receipt_rent = net.rent(net.account(receipt, "confirmed").data.len());
        let oracle_rent = net.rent(net.account(randomness, "confirmed").data.len());
        assert_eq!(
            -tx.sol_delta(net.buyer()),
            (integer(&tx.meta["fee"]) + receipt_rent + oracle_rent + FEE + sol_principal) as i64
        );
        let after = currency.balance(net, net.treasury, "confirmed");
        if currency.program().is_some() {
            assert_eq!(t.payment_mint, currency.mint());
            assert_eq!(after - before, amount.unwrap());
            assert_eq!(
                buyer_before - currency.balance(net, net.buyer(), "confirmed"),
                amount.unwrap()
            );
        }
        let tx = net.success(&tx.signature, "finalized");
        let draw = net.snapshot(&format!("/draws/{receipt}"), tx.slot, |d| {
            d["status"] == "pending"
        });
        assert_eq!(draw["signature"], tx.signature);
        assert_eq!(draw["buyer"], net.buyer().to_string());
        assert_eq!(draw["requestSlot"], tx.slot);
        assert_eq!(draw["payment"]["amount"], amount.unwrap_or(0).to_string());
        if amount.is_some() {
            assert_eq!(draw["payment"]["mint"], currency.mint().to_string());
        }
        tx.report(
            "ORAO fixed reservation",
            json!({"receipt":receipt.to_string(),"buyer":net.buyer().to_string(),
            "mint":currency.mint().to_string(),"principal":t.amount,"oracle_fee":FEE,
            "receipt_rent":receipt_rent,"oracle_rent":oracle_rent,"treasury_after":after}),
        );
        receipt
    }

    pub fn fulfill_fixed(&self, net: &Localnet, address: Pubkey) -> Tx {
        let receipt: Receipt = net.read(address, "confirmed");
        let path = format!("/draws/{address}");
        let pending = net.snapshot_at(&path, 0, |draw| draw["status"] == "pending");
        let stream = net.draw_stream(integer(&pending["cursor"]));
        let tx = self.fulfill(net, receipt.seed, receipt.randomness);
        let tx = net.success(&tx.signature, "finalized");
        let output = self.output(net, receipt.randomness, "finalized");
        let draw = net.snapshot(&format!("/draws/{address}"), tx.slot, |d| {
            d["status"] == "fulfilled"
        });
        Localnet::observe_draw(stream, address, tx.slot);
        assert_eq!(draw["signature"], tx.signature);
        assert_eq!(draw["output"], output.map(|b| format!("{b:02x}")).concat());
        let inventory: Pool = net.read(pool(), "finalized");
        let is_head = inventory.queue[usize::from(inventory.settled)] == address;
        if is_head {
            assert_eq!(
                draw["asset"],
                coin(fixed_selection(&output, inventory.available)).to_string()
            );
        } else {
            assert!(draw["asset"].is_null());
            net.sdk(
                "fixed settlement",
                json!({"payer":net.admin().to_string()}),
                &[],
            );
        }
        tx.report(
            "ORAO fixed fulfillment",
            json!({"receipt":address.to_string(),"head":is_head,"output":draw["output"]}),
        );
        tx
    }

    fn settle_ix(&self, net: &Localnet, address: Pubkey, asset: Pubkey) -> Instruction {
        let r: Receipt = net.read(address, "confirmed");
        ix(
            DRAW,
            accounts::Settle {
                payer: net.admin(),
                pool: pool(),
                receipt: address,
                buyer: net.buyer(),
                randomness: r.randomness,
                asset,
                collection: collection(),
                core_program: CORE,
                system_program: SYSTEM,
            },
            instruction::Settle {},
        )
    }

    pub fn settle_fixed(&self, net: &Localnet, address: Pubkey) -> Pubkey {
        let before: Pool = net.read(pool(), "confirmed");
        assert_eq!(before.queue[usize::from(before.settled)], address);
        let r: Receipt = net.read(address, "confirmed");
        let output = self.output(net, r.randomness, "confirmed");
        let serial = fixed_selection(&output, before.available);
        let asset = coin(serial);
        assert_eq!(net.owner(asset, "confirmed"), pool());
        let original = net.account(asset, "confirmed");
        let settle = self.settle_ix(net, address, asset);
        let built = net.sdk("fixed settlement", json!({"payer":net.admin().to_string(),"receipt":address.to_string(),"asset":asset.to_string(),"serial":serial,"oraoRandomness":r.randomness.to_string()}), std::slice::from_ref(&settle));
        let tx = net.send(&net.admin, &[], &built);
        let tx = net.success(&tx.signature, "finalized");
        assert_eq!(net.owner(asset, "finalized"), net.buyer());
        let won = net.account(asset, "finalized");
        let original = mpl_core::accounts::BaseAssetV1::from_bytes(&original.data).unwrap();
        let won = mpl_core::accounts::BaseAssetV1::from_bytes(&won.data).unwrap();
        assert_eq!(won.name, original.name);
        assert_eq!(
            won.update_authority,
            mpl_core::types::UpdateAuthority::Collection(collection())
        );
        let after: Pool = net.read(pool(), "finalized");
        assert_eq!(after.available, before.available & !(1 << (serial - 1)));
        assert_eq!(after.settled, before.settled + 1);
        let saved: Receipt = net.read(address, "finalized");
        assert_eq!((saved.serial, saved.before), (serial, before.available));
        let draw = net.snapshot(&format!("/draws/{address}"), tx.slot, |d| {
            d["status"] == "settled"
        });
        assert_eq!(draw["signature"], tx.signature);
        assert_eq!(draw["updatedSlot"], tx.slot);
        assert_eq!(draw["buyer"], net.buyer().to_string());
        assert_eq!(draw["asset"], asset.to_string());
        net.reject(
            &net.admin,
            &[],
            &[settle],
            1,
            InventoryError::WaitForHead.into(),
            &[pool(), address, asset, net.buyer()],
        );
        tx.report("ORAO FIFO prize delivery",json!({"receipt":address.to_string(),"asset":asset.to_string(),
            "owner":net.buyer().to_string(),"remaining":after.available.count_ones(),"sequence":saved.sequence}));
        asset
    }
}

fn sdk_purchase(
    net: &Localnet,
    id: [u8; 16],
    currency: Currency,
    fields: Option<Quote>,
    expected: &[Instruction],
) -> Vec<Instruction> {
    net.sdk("orao purchase", json!({"buyer":net.buyer().to_string(),"mint":currency.mint().to_string(),"requestId":id,
        "tokenProgram":currency.program().map(|id|id.to_string()),"treasury":net.treasury.to_string(),"paid":fields.is_some(),
        "amount":fields.map_or(0, |quote|quote.amount),"expiresAt":fields.map_or(0, |quote|quote.expires_at)}), expected)
}

pub fn upgrade(net: &Localnet, keys: &[Pubkey]) {
    upgrade_from(net, ".demo/vrf/pr18/inventory_draw.so", keys);
}

pub fn upgrade_from(net: &Localnet, fixture: &str, keys: &[Pubkey]) {
    let old = Localnet::root().join(fixture);
    let current = Localnet::root().join("target/deploy/gacha.so");
    let wallet = std::env::var("ANCHOR_WALLET").unwrap();
    let image = std::path::PathBuf::from(&wallet).with_file_name("program-dump.so");
    let buffer = image.with_file_name("upgrade-buffer.json");
    write_keypair_file(&Keypair::new(), &buffer).unwrap();
    let identifier = DRAW.to_string();
    let cli = |args: &[&str]| {
        let output = Command::new("solana")
            .args([
                "-u",
                &net.rpc,
                "-k",
                &wallet,
                "--commitment",
                "confirmed",
                "program",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "solana {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    };
    let check_image = |source: &std::path::Path| {
        cli(&["dump", &identifier, image.to_str().unwrap()]);
        let loaded = fs::read(&image).unwrap();
        let want = fs::read(source).unwrap();
        assert!(loaded.starts_with(&want));
        assert!(loaded[want.len()..].iter().all(|&byte| byte == 0));
    };
    let program_data = get_program_data_address(&DRAW).to_string();
    let authority = net.admin().to_string();
    let check_authority = || {
        let info: serde_json::Value =
            serde_json::from_str(&cli(&["show", &identifier, "--output", "json"])).unwrap();
        assert_eq!(info["programdataAddress"], program_data);
        assert_eq!(info["authority"], authority);
    };
    check_authority();
    check_image(&old);
    let program = net.account(DRAW, "confirmed");
    let before = net.accounts(keys, "confirmed");
    assert!(before.iter().all(Option::is_some));
    let output = cli(&[
        "deploy",
        current.to_str().unwrap(),
        "--program-id",
        &identifier,
        "--upgrade-authority",
        &wallet,
        "--buffer",
        buffer.to_str().unwrap(),
        "--use-rpc",
    ]);
    let sig = output
        .lines()
        .find_map(|line| line.trim().strip_prefix("Signature: "))
        .unwrap_or_else(|| panic!("{output}"));
    let tx = net.success(sig, "finalized");
    check_authority();
    check_image(&current);
    assert_eq!(net.account(DRAW, "finalized"), program);
    assert_eq!(net.accounts(keys, "finalized"), before);
    tx.report(
        "upgraded Gacha SBF with pending orders",
        json!({"program":identifier,"programData":program_data,"authority":authority,
            "fixture":fixture,"preserved":keys.iter().map(ToString::to_string).collect::<Vec<_>>()}),
    );
}

fn token_reservations(net: &Localnet, oracle: &Oracle) -> [Pubkey; 2] {
    let token = mint(net, spl_token_interface::ID, false);
    let token22 = mint(net, spl_token_2022_interface::ID, false);
    let fee_token = mint(net, spl_token_2022_interface::ID, true);
    let id = request_id();
    let fields = quote(net, token, AMOUNT, net.treasury, id);
    use payments::DrawError::*;
    for (changed, error) in [
        (
            Quote {
                program: payments::ID,
                ..fields
            },
            WrongProgram,
        ),
        (
            Quote {
                buyer: net.admin(),
                ..fields
            },
            WrongBuyer,
        ),
        (
            Quote {
                request_id: request_id(),
                ..fields
            },
            WrongRequest,
        ),
        (
            Quote {
                treasury: net.buyer(),
                ..fields
            },
            WrongTreasury,
        ),
        (
            Quote {
                mint: payments::ID,
                ..fields
            },
            WrongMint,
        ),
    ] {
        let (receipt, randomness, ixs) = oracle.prepare_fixed(net, id, token, Some(changed));
        net.reject(
            &net.buyer,
            &[],
            &ixs,
            2,
            error.into(),
            &[
                pool(),
                receipt,
                randomness,
                net.buyer(),
                net.treasury,
                token.ata(net.buyer()).unwrap(),
                token.ata(net.treasury).unwrap(),
            ],
        );
    }
    let id = request_id();
    let (receipt, randomness, ixs) = oracle.prepare_fixed(
        net,
        id,
        fee_token,
        Some(quote(net, fee_token, AMOUNT, net.treasury, id)),
    );
    let failed = net.reject(
        &net.buyer,
        &[],
        &ixs,
        2,
        InsufficientPayment.into(),
        &[
            pool(),
            receipt,
            randomness,
            net.buyer(),
            net.treasury,
            fee_token.ata(net.buyer()).unwrap(),
            fee_token.ata(net.treasury).unwrap(),
        ],
    );
    let failed = net.transaction(&failed.signature, "finalized");
    assert!(net
        .accounts(&[receipt, randomness], "finalized")
        .iter()
        .all(Option::is_none));
    failed.report(
        "Token-2022 transfer-fee rollback",
        json!({"error":failed.meta["err"],"principal":AMOUNT}),
    );
    [
        oracle.reserve_fixed(net, request_id(), token, Some(AMOUNT)),
        oracle.reserve_fixed(net, request_id(), token22, Some(AMOUNT)),
    ]
}

pub fn run(net: &Localnet) {
    initialize(net, true);
    let oracle = Oracle::initialize(net);
    let (_, _, unsealed) = oracle.prepare_fixed(net, request_id(), Currency::Sol, None);
    net.reject(
        &net.admin,
        &[&net.buyer],
        &unsealed,
        1,
        InventoryError::PoolNotSealed.into(),
        &[pool(), net.buyer(), net.treasury],
    );
    seed(net);
    let id = request_id();
    let fields = quote(net, Currency::Sol, 15_000, net.treasury, id);
    let (address, randomness, expired) = oracle.prepare_fixed(
        net,
        id,
        Currency::Sol,
        Some(Quote {
            expires_at: 0,
            ..fields
        }),
    );
    let watched = [pool(), address, randomness, net.buyer(), net.treasury];
    net.reject(
        &net.admin,
        &[&net.buyer],
        &expired,
        2,
        payments::DrawError::QuoteExpired.into(),
        &watched,
    );
    let (_, _, paid_ix) = oracle.prepare_fixed(net, id, Currency::Sol, Some(fields));
    net.reject(
        &net.admin,
        &[&net.buyer],
        &paid_ix[1..],
        1,
        payments::DrawError::MissingQuoteSignature.into(),
        &watched,
    );

    let (free, free_randomness, free_ix) =
        oracle.prepare_fixed(net, request_id(), Currency::Sol, None);
    let paid_ix = sdk_purchase(net, id, Currency::Sol, Some(fields), &paid_ix);
    let paid = address;
    let treasury_before = Currency::Sol.balance(net, net.treasury, "confirmed");
    let signatures = [
        net.submit(&net.buyer, &[], &free_ix),
        net.submit(&net.buyer, &[], &paid_ix),
        net.submit(&net.buyer, &[], &paid_ix),
    ];
    let free_tx = net.success(&signatures[0], "finalized");
    let mut accepted = Vec::new();
    let mut rejected = Vec::new();
    for signature in &signatures[1..] {
        let tx = net.transaction(signature, "finalized");
        if tx.meta["err"].is_null() {
            accepted.push(tx);
        } else {
            assert_eq!(tx.meta["err"], json!({"InstructionError":[2,{"Custom":0}]}));
            assert_eq!(tx.sol_delta(net.treasury), 0);
            rejected.push(tx);
        }
    }
    assert_eq!((accepted.len(), rejected.len()), (1, 1));
    assert_eq!(
        Currency::Sol.balance(net, net.treasury, "finalized") - treasury_before,
        2 * FEE + 15_000
    );
    for (receipt, randomness, principal, tx) in [
        (free, free_randomness, 0, free_tx),
        (paid, randomness, 15_000, accepted.pop().unwrap()),
    ] {
        let receipt_rent = net.rent(net.account(receipt, "finalized").data.len());
        let oracle_rent = net.rent(net.account(randomness, "finalized").data.len());
        assert_eq!(tx.sol_delta(receipt), receipt_rent as i64);
        assert_eq!(tx.sol_delta(randomness), oracle_rent as i64);
        assert_eq!(
            -tx.sol_delta(net.buyer()),
            (principal + FEE + receipt_rent + oracle_rent + integer(&tx.meta["fee"])) as i64
        );
        assert_eq!(tx.sol_delta(net.treasury), (principal + FEE) as i64);
        let row = net.snapshot(&format!("/draws/{receipt}"), tx.slot, |d| {
            d["status"] == "pending"
        });
        assert_eq!(row["signature"], tx.signature);
        assert_eq!(row["buyer"], net.buyer().to_string());
        assert_eq!(row["payment"]["amount"], principal.to_string());
        let written: Receipt = net.read(receipt, "finalized");
        assert_eq!(
            (written.buyer, written.amount, written.randomness),
            (net.buyer(), principal, randomness)
        );
        tx.report("ORAO concurrent fixed reservation", json!({
            "receipt": receipt.to_string(), "buyer":net.buyer().to_string(), "principal":principal,
            "receipt_rent":receipt_rent,"oracle_rent":oracle_rent,"oracle_fee":FEE
        }));
    }
    let rejected = rejected.pop().unwrap();
    rejected.report(
        "ORAO duplicate rejected",
        json!({"receipt":paid.to_string(),"error":rejected.meta["err"]}),
    );
    let inventory: Pool = net.read(pool(), "finalized");
    let [head, tail] = inventory.queue.as_slice() else {
        panic!("expected exactly two FIFO reservations")
    };
    assert_ne!(head, tail);
    assert!([free, paid].contains(head) && [free, paid].contains(tail));
    let (head, tail) = (*head, *tail);
    let pending = super::orao_machine::prepare(net, &oracle);
    let mut preserve = vec![pool(), free, free_randomness, paid, randomness];
    preserve.extend(pending.accounts());
    upgrade(net, &preserve);
    super::orao_machine::settle(net, &oracle, pending);

    oracle.fulfill_fixed(net, tail);
    let pending_asset = coin(1);
    let pending = oracle.settle_ix(net, head, pending_asset);
    let out_of_order = oracle.settle_ix(net, tail, pending_asset);
    for (ix, code) in [
        (pending, InventoryError::OraclePending),
        (out_of_order, InventoryError::WaitForHead),
    ] {
        net.reject(
            &net.admin,
            &[],
            &[ix],
            1,
            code.into(),
            &[pool(), free, paid, pending_asset, net.buyer()],
        );
    }
    oracle.fulfill_fixed(net, head);
    let winners = [
        oracle.settle_fixed(net, head).to_string(),
        oracle.settle_fixed(net, tail).to_string(),
    ];
    let token_receipts = token_reservations(net, &oracle);
    for n in (4..100).step_by(3) {
        let batch: Vec<_> = (n..(n + 3).min(100))
            .flat_map(|_| {
                oracle
                    .prepare_fixed(net, request_id(), Currency::Sol, None)
                    .2
            })
            .collect();
        net.send(&net.buyer, &[], &batch);
    }
    let (receipt, randomness, full) = oracle.prepare_fixed(net, request_id(), Currency::Sol, None);
    let failed = net.reject(
        &net.admin,
        &[&net.buyer],
        &full,
        1,
        InventoryError::SoldOut.into(),
        &[pool(), receipt, randomness, net.buyer(), net.treasury],
    );
    let failed = net.transaction(&failed.signature, "finalized");
    let view = net.snapshot(&format!("/pools/{}", pool()), failed.slot, |p| {
        p["requested"] == 100
    });
    assert_eq!(
        (integer(&view["settled"]), integer(&view["remaining"])),
        (2, 98)
    );
    assert_eq!(view["open"], false);
    let inventory = net.snapshot(
        &format!("/users/{}/inventory", net.buyer()),
        failed.slot,
        |_| true,
    );
    let mut indexed: Vec<_> = inventory["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|prize| prize["pool"] == pool().to_string())
        .map(|prize| prize["id"].as_str().unwrap().to_owned())
        .collect();
    indexed.sort();
    let mut winners = winners;
    winners.sort();
    assert_eq!(indexed, winners);
    let mut pulls = Vec::new();
    let mut after = String::new();
    loop {
        let page = net.snapshot(
            &format!("/users/{}/pulls?limit=100&after={after}", net.buyer()),
            failed.slot,
            |_| true,
        );
        pulls.extend(page["items"].as_array().unwrap().iter().cloned());
        let Some(cursor) = page["next"].as_str() else {
            break;
        };
        assert_ne!(cursor, after);
        assert!(pulls.len() <= 103);
        after = cursor.into();
    }
    assert_eq!(
        pulls
            .iter()
            .filter(|draw| draw["pool"] == pool().to_string())
            .count(),
        100
    );
    assert!(pulls
        .iter()
        .any(|draw| draw["id"] == paid.to_string() && draw["payment"]["amount"] == "15000"));
    for receipt in token_receipts {
        oracle.fulfill_fixed(net, receipt);
        oracle.settle_fixed(net, receipt);
    }
    println!("E2E PASS orao_upgrade_and_fifo_transactions: 100 reservations, 4 fixed settlements, 1 weighted settlement, 2 weighted refunds");
}
