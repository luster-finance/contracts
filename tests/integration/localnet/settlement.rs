use super::{
    rpc::{integer, ix, Localnet, Tx},
    setup::*,
};
use anchor_lang::prelude::Pubkey;
use gacha::{
    accounts,
    events::{BuybackExecuted, PaymentClaimed},
    instruction,
    machine::{Machine, Ticket, TicketState},
    InventoryError,
};
use serde_json::{json, Value};
use solana_instruction::Instruction;

pub fn claim_ix(
    net: &Localnet,
    pool: Pubkey,
    receipt: Pubkey,
    currency: Currency,
    recipient: Pubkey,
) -> Instruction {
    ix(
        DRAW,
        accounts::ClaimPayment {
            pool,
            receipt,
            buyer: net.buyer(),
            recipient,
            payment_mint: currency.program().map(|_| currency.mint()),
            escrow_token: currency.ata(receipt),
            recipient_token: currency.ata(recipient),
            token_program: currency.program(),
        },
        instruction::ClaimPayment {},
    )
}

pub fn claim(
    net: &Localnet,
    receipt: Pubkey,
    currency: Currency,
    outcome: &Tx,
    refunded: bool,
) -> Value {
    let ticket: Ticket = net.read(receipt, "confirmed");
    let recipient = if refunded { net.buyer() } else { net.treasury };
    let before = currency.balance(net, recipient, "confirmed");
    let receipt_rent = net.rent(net.account(receipt, "confirmed").data.len());
    let escrow_rent = currency
        .ata(receipt)
        .map(|ata| net.account(ata, "confirmed").lamports);
    let claim = claim_ix(net, ticket.pool, receipt, currency, recipient);
    if currency.program().is_none() {
        let wrong = if refunded { net.treasury } else { net.buyer() };
        let rejected = net.reject(
            &net.admin,
            &[],
            &[claim_ix(net, ticket.pool, receipt, currency, wrong)],
            1,
            InventoryError::InvalidPayment.into(),
            &[ticket.pool, receipt, net.buyer(), net.treasury],
        );
        assert!(rejected.meta["logMessages"]
            .to_string()
            .contains("Error Code: InvalidPayment."));
    }
    let built = net.sdk(
        "claim ticket",
        json!({"receipt":receipt.to_string()}),
        std::slice::from_ref(&claim),
    );
    let tx = net.send(&net.admin, &[], &built);
    let tx = net.success(&tx.signature, "finalized");
    let after = currency.balance(net, recipient, "finalized");
    assert_eq!(after - before, ticket.amount);
    assert_eq!(net.account(receipt, "finalized").lamports, receipt_rent);
    assert!(net.read::<Ticket>(receipt, "finalized").claimed);
    if let Some(escrow) = currency.ata(receipt) {
        assert_eq!(net.accounts(&[escrow], "finalized"), vec![None]);
        assert_eq!(tx.sol_delta(net.buyer()), escrow_rent.unwrap() as i64);
        assert_eq!(tx.sol_delta(escrow), -(escrow_rent.unwrap() as i64));
    } else {
        assert_eq!(tx.sol_delta(recipient), ticket.amount as i64);
        assert_eq!(tx.sol_delta(receipt), -(ticket.amount as i64));
    }
    let draw = net.snapshot(&format!("/draws/{receipt}"), tx.slot, |draw| {
        draw["claim"]["recipient"] == recipient.to_string()
    });
    assert_eq!(
        draw["status"],
        match ticket.state {
            TicketState::Refunded => "refunded",
            TicketState::BoughtBack => "boughtBack",
            _ => "settled",
        }
    );
    assert_eq!(draw["signature"], outcome.signature);
    assert_eq!(draw["updatedSlot"], outcome.slot);
    assert_eq!(draw["claim"]["payment"], payment(currency, ticket.amount));
    assert_eq!(draw["claim"]["refunded"], refunded);
    assert_eq!(draw["claim"]["signature"], tx.signature);
    assert_eq!(draw["claim"]["slot"], tx.slot);
    tx.draw_event::<PaymentClaimed>();
    let mut watched = vec![ticket.pool, receipt, net.buyer(), recipient];
    watched.extend(
        [currency.ata(receipt), currency.ata(recipient)]
            .into_iter()
            .flatten(),
    );
    let code = if escrow_rent.is_some() {
        anchor_lang::error::ErrorCode::AccountNotInitialized.into()
    } else {
        InventoryError::InvalidState.into()
    };
    let rejected = net.reject(
        &net.admin,
        &[],
        std::slice::from_ref(&claim),
        1,
        code,
        &watched,
    );
    let failed = net.transaction(&rejected.signature, "finalized");
    assert_eq!(failed.meta["err"], rejected.meta["err"]);
    if currency.program().is_none() {
        assert!(failed.meta["logMessages"]
            .to_string()
            .contains("Error Code: InvalidState."));
    }
    // The escrow exists and holds the price again, so the claimed ticket itself refuses the transfer.
    let funded_replay = currency.program().map(|_| {
        let refill = [
            currency.create_ata_ix(net, receipt),
            currency.mint_to_ix(net, receipt, ticket.amount),
            claim,
        ];
        let code = InventoryError::InvalidState.into();
        net.reject(&net.admin, &[], &refill, 3, code, &watched)
            .signature
    });
    tx.report(if refunded { "principal refund" } else { "proceeds claim" }, json!({
        "receipt":receipt.to_string(), "mint":currency.mint().to_string(), "recipient":recipient.to_string(),
        "principal":ticket.amount, "balance_before":before, "balance_after":after, "returned_ata_rent":escrow_rent, "escrow":currency.ata(receipt).map(|p|p.to_string()),
        "receipt_rent":receipt_rent, "outcome_signature":outcome.signature, "outcome_slot":outcome.slot,
        "rejected_replay":failed.signature, "rejected_replay_slot":failed.slot,
        "rejected_funded_replay":funded_replay,
    }));
    draw
}

pub fn payment(currency: Currency, amount: u64) -> Value {
    json!({"mint":currency.mint().to_string(),"amount":amount.to_string()})
}

pub fn buyback_ix(
    net: &Localnet,
    receipt: Pubkey,
    currency: Currency,
    ticket: &Ticket,
    position: u8,
    expires: u64,
) -> [Instruction; 2] {
    let offer = digest(&[
        b"luster-machine/buyback",
        DRAW.as_ref(),
        ticket.pool.as_ref(),
        receipt.as_ref(),
        ticket.buyer.as_ref(),
        ticket.asset.as_ref(),
        currency.mint().as_ref(),
        &ticket.buyback_amount.to_le_bytes(),
        &expires.to_le_bytes(),
    ]);
    [
        signed(&net.admin, &offer),
        ix(
            DRAW,
            accounts::Buyback {
                buyer: net.buyer(),
                pool: ticket.pool,
                receipt,
                prize: prize(ticket.pool, ticket.tier, position),
                core: core(ticket.asset),
                system_program: SYSTEM,
                payout: payout(currency, ticket.pool, net.buyer()),
                instructions: INSTRUCTIONS,
            },
            instruction::Buyback {
                position,
                expires_slot: expires,
            },
        ),
    ]
}

pub fn payout(currency: Currency, pool: Pubkey, recipient: Pubkey) -> accounts::CurrencyTransfer {
    accounts::CurrencyTransfer {
        currency_mint: currency.mint(),
        vault: currency.ata(pool).unwrap(),
        destination: currency.ata(recipient).unwrap(),
        token_program: currency.program().unwrap(),
    }
}

/// `before` is the indexed draw, with or without a claim.
pub fn buyback(
    net: &Localnet,
    receipt: Pubkey,
    currency: Currency,
    before: Value,
    position: u8,
    amount: u64,
) {
    let ticket: Ticket = net.read(receipt, "finalized");
    assert!(ticket.state == TicketState::Won);
    assert_eq!(ticket.claimed, !before["claim"].is_null());
    assert_eq!(ticket.buyback_amount, amount);
    assert_eq!(net.owner(ticket.asset, "finalized"), net.buyer());
    let buyer_before = currency.balance(net, net.buyer(), "confirmed");
    let vault_before = currency.balance(net, ticket.pool, "confirmed");
    let machine_before: Machine = net.read(ticket.pool, "confirmed");
    let instructions = buyback_ix(
        net,
        receipt,
        currency,
        &ticket,
        position,
        ticket.buyback_until,
    );
    net.sdk("buyback quote", json!({"receipt":receipt.to_string(),"mint":currency.mint().to_string(),"expiresAt":ticket.buyback_until}), &instructions[..1]);
    let tx = net.send(&net.buyer, &[], &instructions);
    let tx = net.success(&tx.signature, "finalized");
    assert_eq!(net.owner(ticket.asset, "finalized"), ticket.pool);
    let buyer_after = currency.balance(net, net.buyer(), "finalized");
    let vault_after = currency.balance(net, ticket.pool, "finalized");
    assert_eq!(buyer_after - buyer_before, amount);
    assert_eq!(vault_before - vault_after, amount);
    let state: Machine = net.read(ticket.pool, "finalized");
    let tier = ticket.tier as usize;
    assert_eq!(
        state.available[tier],
        machine_before.available[tier] | (1 << position)
    );
    assert_eq!(state.remaining[tier], machine_before.remaining[tier] + 1);
    assert_eq!(state.pending, None);
    let registry = prize(ticket.pool, ticket.tier, position);
    let registry_rent = net.rent(net.account(registry, "finalized").data.len());
    assert_eq!(
        tx.sol_delta(net.buyer()),
        -((registry_rent + integer(&tx.meta["fee"])) as i64)
    );
    let draw = net.snapshot(&format!("/draws/{receipt}"), tx.slot, |d| {
        d["status"] == "boughtBack"
    });
    assert_eq!(draw["claim"], before["claim"]);
    assert_eq!(draw["asset"], ticket.asset.to_string());
    let indexed = net.snapshot(&format!("/buybacks/{receipt}"), tx.slot, |b| {
        b["id"] == receipt.to_string()
    });
    assert_eq!(indexed["slot"], tx.slot);
    assert_eq!(indexed["buyer"], net.buyer().to_string());
    assert_eq!(indexed["payment"], payment(currency, amount));
    assert_eq!(indexed["signature"], tx.signature);
    assert_eq!(draw["signature"], before["signature"]);
    assert_eq!(draw["updatedSlot"], before["updatedSlot"]);
    tx.draw_event::<BuybackExecuted>();
    // The signed offer names no position. A free one lets the repeat reach the state of the ticket.
    let free = (position + 1) % 128;
    let repeat = buyback_ix(net, receipt, currency, &ticket, free, ticket.buyback_until);
    let refused = net.reject(
        &net.buyer,
        &[],
        &repeat,
        2,
        InventoryError::NoBuyback.into(),
        &[
            ticket.pool,
            receipt,
            ticket.asset,
            registry,
            prize(ticket.pool, ticket.tier, free),
            net.buyer(),
            currency.ata(ticket.pool).unwrap(),
            currency.ata(net.buyer()).unwrap(),
        ],
    );
    tx.report("weighted buyback", json!({"receipt":receipt.to_string(),"asset":ticket.asset.to_string(),
        "buyer":net.buyer().to_string(),"asset_owner":ticket.pool.to_string(),"principal":amount,
        "buyer_before":buyer_before,"buyer_after":buyer_after,"vault_before":vault_before,"vault_after":vault_after,
        "registry_rent":registry_rent,"remaining":state.remaining,"rejected_replay":refused.signature,
    }));
}
