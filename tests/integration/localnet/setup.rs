use super::{
    ecvrf::hex,
    rpc::{integer, ix, pda, Localnet},
};
use anchor_lang::{
    prelude::Pubkey,
    solana_program::{bpf_loader_upgradeable::get_program_data_address, program_pack::Pack},
};
use gacha::{
    accounts, instruction,
    machine::{Machine, Policy},
    Pool,
};
use mpl_core::instructions::{CreateV2, CreateV2InstructionArgs};
use serde_json::json;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_sdk_ids::{ed25519_program, system_program, sysvar};
use solana_sha256_hasher::hashv;
use solana_signer::Signer;
use solana_system_interface::instruction::{create_account, transfer};
use spl_associated_token_account_interface::{
    address::get_associated_token_address_with_program_id,
    instruction::create_associated_token_account_idempotent,
};
use spl_token_2022_interface::{
    extension::{
        transfer_fee::instruction::initialize_transfer_fee_config, ExtensionType,
        StateWithExtensions,
    },
    state::{Account, Mint},
};

pub const DRAW: Pubkey = gacha::ID;
pub const SYSTEM: Pubkey = system_program::ID;
pub const INSTRUCTIONS: Pubkey = sysvar::instructions::ID;
pub const CORE: Pubkey = mpl_core::ID;
pub const NATIVE: Pubkey = payments::NATIVE_MINT;

pub fn pool() -> Pubkey {
    pda(DRAW, &[b"pool"])
}
pub fn collection() -> Pubkey {
    pda(DRAW, &[b"collection"])
}
pub fn coin(serial: u8) -> Pubkey {
    pda(DRAW, &[b"coin", &[serial]])
}
pub fn config() -> Pubkey {
    pda(payments::ID, &[b"paid-config"])
}
pub fn prize(pool: Pubkey, tier: u8, position: u8) -> Pubkey {
    pda(DRAW, &[b"prize", pool.as_ref(), &[tier], &[position]])
}
pub fn ticket(pool: Pubkey, buyer: Pubkey, request_id: [u8; 16]) -> Pubkey {
    pda(
        DRAW,
        &[b"ticket", pool.as_ref(), buyer.as_ref(), &request_id],
    )
}
pub fn ecvrf_record(receipt: Pubkey) -> Pubkey {
    pda(DRAW, &[b"ecvrf-record", receipt.as_ref()])
}

pub fn initialize(net: &Localnet, test_authorities: bool) {
    net.send(
        &net.admin,
        &[],
        &[
            transfer(&net.admin(), &net.buyer(), 5_000_000_000),
            transfer(&net.admin(), &net.treasury, 2_000_000_000),
        ],
    );
    let inventory = |admin| {
        ix(
            DRAW,
            accounts::Initialize {
                admin,
                pool: pool(),
                collection: collection(),
                program: DRAW,
                program_data: get_program_data_address(&DRAW),
                core_program: CORE,
                system_program: SYSTEM,
            },
            instruction::Initialize {},
        )
    };
    let paid = |admin, quote_signer, treasury| {
        ix(
            payments::ID,
            payments::accounts::InitializePaid {
                admin,
                config: config(),
                program: payments::ID,
                program_data: get_program_data_address(&payments::ID),
                system_program: SYSTEM,
            },
            payments::instruction::InitializePaid {
                quote_signer,
                treasury,
            },
        )
    };
    if test_authorities {
        let expected = anchor_lang::error::ErrorCode::ConstraintRaw.into();
        net.reject(
            &net.buyer,
            &[],
            &[inventory(net.buyer())],
            1,
            expected,
            &[pool(), collection()],
        );
        net.reject(
            &net.buyer,
            &[],
            &[paid(net.buyer(), net.buyer(), net.buyer())],
            1,
            payments::DrawError::Unauthorized.into(),
            &[config()],
        );
    }
    let initial = if test_authorities {
        (Pubkey::new_unique(), net.admin())
    } else {
        (net.admin(), net.treasury)
    };
    let initialize = net.sdk(
        "initialize inventory and payments",
        json!({"admin":net.admin().to_string(),
        "quoteSigner":initial.0.to_string(),"treasury":initial.1.to_string()}),
        &[
            inventory(net.admin()),
            paid(net.admin(), initial.0, initial.1),
        ],
    );
    net.send(&net.admin, &[], &initialize);
    if test_authorities {
        let config_values = || {
            let account = net.account(config(), "confirmed");
            assert_eq!(account.owner, payments::ID);
            let paid = <payments::PaidConfig as anchor_lang::AccountDeserialize>::try_deserialize(
                &mut account.data.as_slice(),
            )
            .unwrap();
            (paid.admin, paid.quote_signer, paid.treasury)
        };
        assert_eq!(config_values(), (net.admin(), initial.0, initial.1));
        let rotate = |admin, treasury| {
            ix(
                payments::ID,
                payments::accounts::UpdatePaidConfig {
                    admin,
                    config: config(),
                },
                payments::instruction::UpdatePaidConfig {
                    quote_signer: admin,
                    treasury,
                },
            )
        };
        net.reject(
            &net.buyer,
            &[],
            &[rotate(net.buyer(), net.buyer())],
            1,
            payments::DrawError::Unauthorized.into(),
            &[config()],
        );
        let built = net.sdk("rotate payments", json!({"admin":net.admin().to_string(),"quoteSigner":net.admin().to_string(),"treasury":net.treasury.to_string()}), &[rotate(net.admin(), net.treasury)]);
        net.send(&net.admin, &[], &built);
        assert_eq!(config_values(), (net.admin(), net.admin(), net.treasury));
    }
}

pub fn seed(net: &Localnet) {
    let instructions: Vec<_> = (1..=100)
        .map(|serial| {
            ix(
                DRAW,
                accounts::Seed {
                    admin: net.admin(),
                    pool: pool(),
                    asset: coin(serial),
                    collection: collection(),
                    core_program: CORE,
                    system_program: SYSTEM,
                },
                instruction::Seed {
                    serial,
                    name: format!("Coin {serial}"),
                    metadata_hash: digest(&[serial.to_string().as_bytes()]),
                },
            )
        })
        .collect();
    net.sdk("seed inventory", json!({"admin":net.admin().to_string(),"serial":1,"name":"Coin 1","metadataHash":digest(&[b"1"])}), &instructions[..1]);
    for batch in instructions.chunks(5) {
        net.send(&net.admin, &[], batch);
    }
    let state = net.read::<Pool>(pool(), "confirmed");
    assert_eq!(state.seeded, 100);
    assert_eq!(state.available, (1u128 << 100) - 1);
    // The operator approves this hash before any coin exists. If the program computes another one, the coins are minted
    // and cannot be changed when the pool script notices it.
    let coins: Vec<_> = (1..=100)
        .map(|serial: u8| {
            let metadata = digest(&[serial.to_string().as_bytes()]);
            json!({"serial":serial,"metadataSha256":hex(&metadata)})
        })
        .collect();
    let approved: String =
        serde_json::from_slice(&net.sdk_output("inventory root", json!({ "coins": coins })))
            .unwrap();
    assert_eq!(hex(&state.root), approved, "SDK inventory root");
    println!("SDK PASS inventory root");
}

#[derive(Clone, Copy)]
pub enum Currency {
    Sol,
    Token { mint: Pubkey, program: Pubkey },
}

impl Currency {
    pub fn mint(self) -> Pubkey {
        match self {
            Self::Sol => NATIVE,
            Self::Token { mint, .. } => mint,
        }
    }
    pub fn program(self) -> Option<Pubkey> {
        match self {
            Self::Sol => None,
            Self::Token { program, .. } => Some(program),
        }
    }
    pub fn ata(self, owner: Pubkey) -> Option<Pubkey> {
        self.program().map(|program| {
            get_associated_token_address_with_program_id(&owner, &self.mint(), &program)
        })
    }
    pub fn create_ata_ix(self, net: &Localnet, owner: Pubkey) -> Instruction {
        create_associated_token_account_idempotent(
            &net.admin(),
            &owner,
            &self.mint(),
            &self.program().unwrap(),
        )
    }
    pub fn create_ata(self, net: &Localnet, owner: Pubkey) {
        net.send(&net.admin, &[], &[self.create_ata_ix(net, owner)]);
    }
    pub fn mint_to_ix(self, net: &Localnet, owner: Pubkey, amount: u64) -> Instruction {
        spl_token_2022_interface::instruction::mint_to(
            &self.program().unwrap(),
            &self.mint(),
            &self.ata(owner).unwrap(),
            &net.admin(),
            &[],
            amount,
        )
        .unwrap()
    }
    pub fn mint_to(self, net: &Localnet, owner: Pubkey, amount: u64) {
        net.send(&net.admin, &[], &[self.mint_to_ix(net, owner, amount)]);
    }
    pub fn balance(self, net: &Localnet, owner: Pubkey, commitment: &str) -> u64 {
        match self {
            Self::Sol => integer(
                &net.call(
                    "getBalance",
                    json!([owner.to_string(), {"commitment":commitment}]),
                )["value"],
            ),
            Self::Token { mint, program } => {
                let account = net.account(self.ata(owner).unwrap(), commitment);
                assert_eq!(account.owner, program);
                let token = StateWithExtensions::<Account>::unpack(&account.data)
                    .unwrap()
                    .base;
                assert_eq!((token.mint, token.owner), (mint, owner));
                token.amount
            }
        }
    }
}

pub fn mint(net: &Localnet, program: Pubkey, fee: bool) -> Currency {
    let mint = Keypair::new();
    let admin = net.admin();
    let address = mint.pubkey();
    let space = if fee {
        ExtensionType::try_calculate_account_len::<Mint>(&[ExtensionType::TransferFeeConfig])
            .unwrap()
    } else {
        Mint::LEN
    };
    let mut instructions = vec![create_account(
        &admin,
        &address,
        net.rent(space),
        space as u64,
        &program,
    )];
    if fee {
        instructions.push(
            initialize_transfer_fee_config(
                &program,
                &address,
                Some(&admin),
                Some(&admin),
                100,
                2_500_000,
            )
            .unwrap(),
        );
    }
    instructions.push(
        spl_token_2022_interface::instruction::initialize_mint2(
            &program, &address, &admin, None, 6,
        )
        .unwrap(),
    );
    net.send(&net.admin, &[&mint], &instructions);
    let currency = Currency::Token {
        mint: address,
        program,
    };
    for owner in [net.buyer(), net.treasury] {
        currency.create_ata(net, owner);
    }
    currency.mint_to(net, net.buyer(), 10_000_000);
    currency
}

pub fn create_machine(
    net: &Localnet,
    pool_id: u64,
    currency: Currency,
    price: u64,
    timeout: u64,
) -> Pubkey {
    let pool = pda(DRAW, &[b"machine", &pool_id.to_le_bytes()]);
    let policy = Policy {
        weights: [80, 15, 4, 1],
        buyback_bps: 2500,
        timeout_slots: timeout,
    };
    let create = ix(
        DRAW,
        accounts::CreateMachine {
            payer: net.admin(),
            authority: net.admin(),
            program: DRAW,
            program_data: get_program_data_address(&DRAW),
            pool,
            currency_mint: currency.mint(),
            system_program: SYSTEM,
        },
        instruction::CreateMachine {
            pool_id,
            admin: net.admin(),
            quote_signer: net.admin(),
            treasury: net.treasury,
            price,
            policy,
        },
    );
    net.send(&net.admin, &[], &[create]);
    assert!(net.read::<Machine>(pool, "confirmed").paused);
    net.send(&net.admin, &[], &[update_machine(net, pool, policy, false)]);
    currency.create_ata(net, pool);
    pool
}

pub fn update_machine(net: &Localnet, pool: Pubkey, policy: Policy, paused: bool) -> Instruction {
    ix(
        DRAW,
        accounts::ManageMachine {
            admin: net.admin(),
            pool,
        },
        instruction::UpdateMachine {
            admin: net.admin(),
            quote_signer: net.admin(),
            treasury: net.treasury,
            policy,
            paused,
        },
    )
}

pub fn core(asset: Pubkey) -> accounts::CoreAsset {
    accounts::CoreAsset {
        asset,
        core_program: CORE,
        collection: None,
    }
}

pub fn create_asset(net: &Localnet, asset: &Keypair, update_authority: Pubkey) -> Instruction {
    CreateV2 {
        asset: asset.pubkey(),
        collection: None,
        authority: None,
        payer: net.admin(),
        owner: Some(net.admin()),
        update_authority: Some(update_authority),
        system_program: SYSTEM,
        log_wrapper: None,
    }
    .instruction(CreateV2InstructionArgs {
        data_state: mpl_core::types::DataState::AccountState,
        name: "Draw prize".into(),
        uri: "https://example.org/prize".into(),
        plugins: None,
        external_plugin_adapters: None,
    })
}

pub fn register(
    net: &Localnet,
    pool: Pubkey,
    asset: Pubkey,
    tier: u8,
    position: u8,
) -> Instruction {
    ix(
        DRAW,
        accounts::RegisterPrize {
            payer: net.admin(),
            admin: net.admin(),
            pool,
            prize: prize(pool, tier, position),
            core: core(asset),
            system_program: SYSTEM,
        },
        instruction::RegisterPrize {
            tier,
            position,
            declared_value: 200_000,
        },
    )
}

pub fn register_asset(net: &Localnet, pool: Pubkey, tier: u8, position: u8) -> Pubkey {
    let asset = Keypair::new();
    net.send(
        &net.admin,
        &[&asset],
        &[
            create_asset(net, &asset, pool),
            register(net, pool, asset.pubkey(), tier, position),
        ],
    );
    assert_eq!(net.owner(asset.pubkey(), "confirmed"), pool);
    asset.pubkey()
}

pub fn digest(parts: &[&[u8]]) -> [u8; 32] {
    hashv(parts).to_bytes()
}

pub fn request_id() -> [u8; 16] {
    Keypair::new().pubkey().to_bytes()[..16].try_into().unwrap()
}

pub fn chain_time(net: &Localnet, commitment: &str) -> i64 {
    let clock = net.account(sysvar::clock::ID, commitment);
    i64::from_le_bytes(clock.data[32..40].try_into().unwrap())
}

#[derive(Clone, Copy)]
pub struct Quote {
    pub program: Pubkey,
    pub buyer: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub treasury: Pubkey,
    pub expires_at: i64,
    pub request_id: [u8; 16],
}

impl Quote {
    pub fn encode(self) -> Vec<u8> {
        [
            b"LUSQUOTE".as_slice(),
            self.program.as_ref(),
            self.buyer.as_ref(),
            self.mint.as_ref(),
            &self.amount.to_le_bytes(),
            self.treasury.as_ref(),
            &self.expires_at.to_le_bytes(),
            &self.request_id,
        ]
        .concat()
    }
}

pub fn quote(
    net: &Localnet,
    currency: Currency,
    amount: u64,
    treasury: Pubkey,
    request_id: [u8; 16],
    expires_at: i64,
) -> Quote {
    Quote {
        program: DRAW,
        buyer: net.buyer(),
        mint: currency.mint(),
        amount,
        treasury,
        request_id,
        expires_at,
    }
}

pub fn signed(signer: &Keypair, message: &[u8]) -> Instruction {
    // Native Ed25519 instruction carrying one signature and its message in this instruction.
    let mut bytes = vec![1, 0];
    for offset in [
        48,
        u16::MAX,
        16,
        u16::MAX,
        112,
        message.len() as u16,
        u16::MAX,
    ] {
        bytes.extend_from_slice(&offset.to_le_bytes());
    }
    bytes.extend_from_slice(signer.pubkey().as_ref());
    bytes.extend_from_slice(signer.sign_message(message).as_ref());
    bytes.extend_from_slice(message);
    Instruction {
        program_id: ed25519_program::ID,
        accounts: vec![],
        data: bytes,
    }
}

pub fn fixed_selection(output: &[u8], available: u128) -> u8 {
    let serials: Vec<_> = (1..=100)
        .filter(|serial| available & (1 << (serial - 1)) != 0)
        .collect();
    let n = serials.len() as u64;
    let minimum = (1u64 << 32) % n;
    (0u32..)
        .find_map(|round| {
            digest(&[b"luster-inventory/select", output, &round.to_le_bytes()])
                .as_chunks::<4>()
                .0
                .iter()
                .map(|word| u64::from(u32::from_le_bytes(*word)))
                .find(|word| *word >= minimum)
                .map(|word| serials[(word % n) as usize])
        })
        .unwrap()
}

pub fn weighted_selection(output: &[u8], weights: [u32; 4], available: [u128; 4]) -> (u8, u8) {
    let sample = |domain: &[u8], limit: u64| {
        let minimum = ((1u128 << 64) % u128::from(limit)) as u64;
        let mut hash = digest(&[b"luster-machine/select", domain, output]);
        loop {
            if let Some(word) = hash
                .as_chunks::<8>()
                .0
                .iter()
                .map(|word| u64::from_le_bytes(*word))
                .find(|word| *word >= minimum)
            {
                break word % limit;
            }
            assert_eq!(output.len(), 32, "Expected a 32-byte selection seed");
            hash = digest(&[b"luster-machine/magic-retry", &hash]);
        }
    };
    let populated: Vec<_> = (0..4).filter(|&tier| available[tier] != 0).collect();
    let limit = populated.iter().map(|&tier| u64::from(weights[tier])).sum();
    let mut rank = sample(b"tier", limit);
    for tier in populated {
        let weight = u64::from(weights[tier]);
        if rank < weight {
            let positions: Vec<_> = (0..128)
                .filter(|&position| available[tier] & (1 << position) != 0)
                .collect();
            let position = positions[sample(b"position", positions.len() as u64) as usize];
            return (tier as u8, position);
        }
        rank -= weight;
    }
    unreachable!()
}
