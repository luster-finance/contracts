use anchor_lang::{prelude::Pubkey, AccountDeserialize, Event, InstructionData, ToAccountMetas};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::blocking::Client;
use serde_json::{json, Value};
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::{read_keypair_file, Keypair};
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use std::{
    cell::Cell,
    env,
    path::Path,
    process::Command,
    str::FromStr,
    thread::sleep,
    time::{Duration, Instant},
};

pub struct Localnet {
    http: Client,
    pub rpc: String,
    pub indexer: String,
    pub admin: Keypair,
    pub buyer: Keypair,
    pub treasury: Pubkey,
    nonce: Cell<u32>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Account {
    pub lamports: u64,
    pub data: Vec<u8>,
    pub owner: Pubkey,
}

pub struct Tx {
    pub signature: String,
    pub slot: u64,
    pub meta: Value,
    pub keys: Vec<Pubkey>,
}

impl Tx {
    pub fn sol_delta(&self, address: Pubkey) -> i64 {
        let i = self.keys.iter().position(|&key| key == address).unwrap();
        integer(&self.meta["postBalances"][i]) as i64 - integer(&self.meta["preBalances"][i]) as i64
    }

    pub fn report(&self, case: &str, fields: Value) {
        println!(
            "{}",
            json!({"case": case, "signature": self.signature, "slot": self.slot,
                   "fee": self.meta["fee"], "observed": fields})
        );
    }

    pub fn draw_event<E: Event>(&self) -> E {
        let draw = gacha::ID.to_string();
        let mut programs = Vec::new();
        let mut events = Vec::new();
        for line in self.meta["logMessages"].as_array().unwrap() {
            let line = string(line);
            if let Some((program, _)) = line
                .strip_prefix("Program ")
                .and_then(|message| message.split_once(" invoke ["))
            {
                programs.push(program);
            } else if line.starts_with("Program ") && line.ends_with(" success") {
                programs.pop();
            } else if let Some(data) = line.strip_prefix("Program data: ") {
                if programs.last() == Some(&draw.as_str()) {
                    events.push(STANDARD.decode(data).unwrap());
                }
            }
        }
        let [event] = events.as_slice() else {
            panic!(
                "{}: expected one draw event, got {}",
                self.signature,
                events.len()
            );
        };
        let event = event.strip_prefix(E::DISCRIMINATOR).unwrap_or_else(|| {
            panic!(
                "{}: expected {}",
                self.signature,
                std::any::type_name::<E>()
            )
        });
        let units = integer(&self.meta["computeUnitsConsumed"]);
        assert!(
            (1..200_000).contains(&units),
            "{}: {} CU",
            self.signature,
            units
        );
        E::try_from_slice(event).unwrap()
    }
}

impl Localnet {
    pub fn from_env() -> Self {
        let endpoint = |name| {
            let url =
                reqwest::Url::parse(&env::var(name).unwrap_or_else(|_| panic!("Missing {name}")))
                    .unwrap();
            assert_eq!(url.scheme(), "http");
            assert_eq!(url.host_str(), Some("127.0.0.1"));
            assert!(url.port().is_some());
            url.origin().ascii_serialization()
        };
        Self {
            http: Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(8))
                .build()
                .unwrap(),
            rpc: endpoint("ANCHOR_PROVIDER_URL"),
            indexer: endpoint("INDEXER_TEST_URL"),
            admin: read_keypair_file(env::var("ANCHOR_WALLET").unwrap()).unwrap(),
            buyer: Keypair::new(),
            treasury: Pubkey::new_unique(),
            nonce: Cell::new(0),
        }
    }

    pub fn admin(&self) -> Pubkey {
        self.admin.pubkey()
    }
    pub fn buyer(&self) -> Pubkey {
        self.buyer.pubkey()
    }

    pub fn sdk_output(&self, action: &str, args: Value) -> Vec<u8> {
        let output = Command::new("bun")
            .args(["tests/e2e/draw-sdk.ts", action, &args.to_string()])
            .current_dir(Self::root())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{action}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    }

    pub fn sdk(&self, action: &str, args: Value, expected: &[Instruction]) -> Vec<Instruction> {
        let rows: Vec<Value> = serde_json::from_slice(&self.sdk_output(action, args)).unwrap();
        let instructions: Vec<_> = rows
            .iter()
            .map(|row| Instruction {
                program_id: key(&row["program"]),
                accounts: row["accounts"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|account| AccountMeta {
                        pubkey: key(&account["address"]),
                        is_signer: account["isSigner"].as_bool().unwrap(),
                        is_writable: account["isWritable"].as_bool().unwrap(),
                    })
                    .collect(),
                data: STANDARD.decode(string(&row["data"])).unwrap(),
            })
            .collect();
        assert_eq!(instructions, expected, "SDK {action}");
        println!("SDK PASS {action}");
        instructions
    }

    pub fn call(&self, method: &str, params: Value) -> Value {
        let reply: Value = self
            .http
            .post(&self.rpc)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}))
            .send()
            .unwrap_or_else(|e| panic!("{method} at {}: {e}", self.rpc))
            .error_for_status()
            .unwrap()
            .json()
            .unwrap();
        assert!(reply.get("error").is_none(), "{method}: {reply}");
        reply
            .get("result")
            .unwrap_or_else(|| panic!("{method}: {reply}"))
            .clone()
    }

    pub fn slot(&self) -> u64 {
        integer(&self.call("getSlot", json!([{"commitment":"confirmed"}])))
    }

    pub fn wait_slot(&self, slot: u64) {
        eventually(&format!("confirmed slot {slot}"), || {
            (self.slot() >= slot).then_some(())
        });
    }

    pub fn rent(&self, size: usize) -> u64 {
        integer(&self.call(
            "getMinimumBalanceForRentExemption",
            json!([size,{"commitment":"confirmed"}]),
        ))
    }

    pub fn accounts(&self, keys: &[Pubkey], commitment: &str) -> Vec<Option<Account>> {
        let addresses: Vec<_> = keys.iter().map(ToString::to_string).collect();
        self.call(
            "getMultipleAccounts",
            json!([addresses,{"commitment":commitment,"encoding":"base64"}]),
        )["value"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| (!value.is_null()).then(|| decode_account(value)))
            .collect()
    }

    pub fn account(&self, address: Pubkey, commitment: &str) -> Account {
        self.accounts(&[address], commitment)
            .pop()
            .flatten()
            .unwrap_or_else(|| panic!("missing {commitment} account {address}"))
    }

    pub fn read<T: AccountDeserialize>(&self, address: Pubkey, commitment: &str) -> T {
        let account = self.account(address, commitment);
        assert_eq!(account.owner, gacha::ID, "{address}");
        T::try_deserialize(&mut account.data.as_slice())
            .unwrap_or_else(|e| panic!("{address}: {e}"))
    }

    pub fn owner(&self, asset: Pubkey, commitment: &str) -> Pubkey {
        let account = self.account(asset, commitment);
        assert_eq!(account.owner, mpl_core::ID);
        mpl_core::accounts::BaseAssetV1::from_bytes(&account.data)
            .unwrap()
            .owner
    }

    pub fn submit(
        &self,
        payer: &Keypair,
        additional: &[&Keypair],
        instructions: &[Instruction],
    ) -> String {
        let tx = self.sign(payer, additional, instructions);
        let wire = STANDARD.encode(bincode::serialize(&tx).unwrap());
        let signature = self.call(
            "sendTransaction",
            json!([wire,{"encoding":"base64","skipPreflight":true,
            "preflightCommitment":"confirmed","maxRetries":3}]),
        );
        assert_eq!(string(&signature), tx.signatures[0].to_string());
        string(&signature).into()
    }

    /// Runs a signed transaction on the confirmed bank without landing it.
    pub fn simulate(
        &self,
        payer: &Keypair,
        instructions: &[Instruction],
        addresses: &[Pubkey],
    ) -> Vec<Account> {
        let value = &self.simulation(payer, instructions, addresses)["value"];
        assert!(value["err"].is_null(), "{value}");
        let accounts = value["accounts"].as_array().unwrap();
        accounts.iter().map(decode_account).collect()
    }

    /// The chain time of the confirmed bank that ran the instructions, and their error.
    pub fn simulated_at(&self, payer: &Keypair, instructions: &[Instruction]) -> (i64, Value) {
        let simulation = self.simulation(payer, instructions, &[]);
        let slot = &simulation["context"]["slot"];
        let time = eventually(&format!("time of slot {slot}"), || {
            self.call("getBlockTime", json!([slot])).as_i64()
        });
        (time, simulation["value"]["err"].clone())
    }

    fn simulation(
        &self,
        payer: &Keypair,
        instructions: &[Instruction],
        addresses: &[Pubkey],
    ) -> Value {
        let tx = self.sign(payer, &[], instructions);
        let addresses: Vec<_> = addresses.iter().map(ToString::to_string).collect();
        self.call(
            "simulateTransaction",
            json!([STANDARD.encode(bincode::serialize(&tx).unwrap()), {
                "encoding":"base64", "sigVerify":true, "commitment":"confirmed",
                "accounts":{"encoding":"base64", "addresses":addresses},
            }]),
        )
    }

    fn sign(
        &self,
        payer: &Keypair,
        additional: &[&Keypair],
        instructions: &[Instruction],
    ) -> Transaction {
        let n = self.nonce.get() + 1;
        self.nonce.set(n);
        let mut ixs = vec![ComputeBudgetInstruction::set_compute_unit_limit(
            1_400_000 - n,
        )];
        ixs.extend_from_slice(instructions);
        let hash = self.call("getLatestBlockhash", json!([{"commitment":"confirmed"}]));
        let hash = string(&hash["value"]["blockhash"]).parse().unwrap();
        let message = Message::new(&ixs, Some(&payer.pubkey()));
        let mut signers = vec![payer];
        signers.extend(
            additional
                .iter()
                .copied()
                .filter(|k| k.pubkey() != payer.pubkey()),
        );
        Transaction::new(&signers, message, hash)
    }

    pub fn send(
        &self,
        payer: &Keypair,
        additional: &[&Keypair],
        instructions: &[Instruction],
    ) -> Tx {
        let sig = self.submit(payer, additional, instructions);
        self.success(&sig, "confirmed")
    }

    pub fn success(&self, signature: &str, commitment: &str) -> Tx {
        let tx = self.transaction(signature, commitment);
        assert!(
            tx.meta["err"].is_null(),
            "{signature} at {}: {}",
            tx.slot,
            tx.meta
        );
        tx
    }

    pub fn transaction(&self, signature: &str, commitment: &str) -> Tx {
        eventually(&format!("{commitment} transaction {signature}"), || {
            self.lookup_transaction(signature, commitment)
        })
    }

    pub fn lookup_transaction(&self, signature: &str, commitment: &str) -> Option<Tx> {
        let record = self.call(
            "getTransaction",
            json!([signature,{
                "commitment":commitment,"encoding":"json","maxSupportedTransactionVersion":0
            }]),
        );
        (!record.is_null()).then(|| {
            assert!(
                record["meta"]
                    .as_object()
                    .is_some_and(|meta| meta.contains_key("err")),
                "{signature}: missing transaction metadata"
            );
            let mut keys: Vec<_> = record["transaction"]["message"]["accountKeys"]
                .as_array()
                .unwrap()
                .iter()
                .map(key)
                .collect();
            for access in ["writable", "readonly"] {
                if let Some(addresses) = record["meta"]["loadedAddresses"][access].as_array() {
                    keys.extend(addresses.iter().map(key));
                }
            }
            Tx {
                signature: signature.into(),
                slot: integer(&record["slot"]),
                meta: record["meta"].clone(),
                keys,
            }
        })
    }

    pub fn reject(
        &self,
        payer: &Keypair,
        additional: &[&Keypair],
        instructions: &[Instruction],
        index: u8,
        code: u32,
        watched: &[Pubkey],
    ) -> Tx {
        let mut before = self.accounts(watched, "confirmed");
        let signature = self.submit(payer, additional, instructions);
        let tx = self.transaction(&signature, "confirmed");
        assert_eq!(
            tx.meta["err"],
            json!({"InstructionError":[index,{"Custom":code}]}),
            "{signature}: {}",
            tx.meta
        );
        let after = self.accounts(watched, "confirmed");
        for (&address, account) in watched.iter().zip(&mut before) {
            if address == payer.pubkey() {
                account.as_mut().unwrap().lamports -= integer(&tx.meta["fee"]);
            }
        }
        assert_eq!(
            after, before,
            "failed transaction {signature} changed watched accounts"
        );
        tx
    }

    pub fn snapshot(&self, path: &str, slot: u64, ready: impl Fn(&Value) -> bool) -> Value {
        self.snapshot_at(path, slot, ready)["data"].clone()
    }

    pub fn snapshot_at(&self, path: &str, slot: u64, ready: impl Fn(&Value) -> bool) -> Value {
        eventually(&format!("indexer {path} finalized through {slot}"), || {
            let response = self
                .http
                .get(format!("{}{path}", self.indexer))
                .send()
                .unwrap();
            match response.status().as_u16() {
                404 | 503 => return None,
                200 => {}
                code => panic!("indexer {path} returned HTTP {code}"),
            }
            let snapshot: Value = response.json().unwrap();
            (snapshot["finalized"]["slot"].as_u64().unwrap_or(0) >= slot
                && ready(&snapshot["data"]))
            .then_some(snapshot)
        })
    }

    pub fn root() -> &'static Path {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
    }
}

pub fn eventually<T>(label: &str, mut inspect: impl FnMut() -> Option<T>) -> T {
    let end = Instant::now() + Duration::from_secs(95);
    loop {
        if let Some(value) = inspect() {
            return value;
        }
        assert!(Instant::now() < end, "timed out waiting for {label}");
        sleep(Duration::from_millis(150));
    }
}

fn decode_account(value: &Value) -> Account {
    Account {
        lamports: integer(&value["lamports"]),
        data: STANDARD.decode(string(&value["data"][0])).unwrap(),
        owner: key(&value["owner"]),
    }
}

pub fn integer(value: &Value) -> u64 {
    value
        .as_u64()
        .unwrap_or_else(|| panic!("expected unsigned integer, got {value}"))
}

pub fn string(value: &Value) -> &str {
    value
        .as_str()
        .unwrap_or_else(|| panic!("expected string, got {value}"))
}

pub fn key(value: &Value) -> Pubkey {
    Pubkey::from_str(string(value)).unwrap()
}

pub fn ix(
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

pub fn pda(program: Pubkey, seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &program).0
}
