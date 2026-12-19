use super::*;
use std::process::Command;

fn relayer(net: &Localnet, receipt: Pubkey, mode: &str) -> Value {
    let result = Command::new("bun")
        .args([
            "tests/e2e/item379-relayer.ts",
            &pool().to_string(),
            &receipt.to_string(),
            mode,
        ])
        .current_dir(Localnet::root())
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{mode}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    let state: Value = serde_json::from_slice(&result.stdout).unwrap();
    println!(
        "{}",
        json!({"case":"relayer observation","receipt":receipt.to_string(),"mode":mode,"observed":state}),
    );
    assert_eq!(net.read::<Ticket>(receipt, "finalized").buyer, net.buyer());
    state
}

fn claim_principal(net: &Localnet, order: &Order, recipient: Pubkey, status: &str) {
    let before = net.account(recipient, "finalized").lamports;
    let expected =
        super::super::settlement::claim_ix(net, pool(), order.receipt, order.currency, recipient);
    let built = net.sdk(
        "claim ticket",
        json!({"receipt": order.receipt.to_string()}),
        &[expected],
    );
    let sent = net.send(&net.admin, &[], &built);
    let finalized = net.success(&sent.signature, "finalized");
    finalized.report("finalized claim", json!({"receipt":order.receipt.to_string()}));
    let after = net.account(recipient, "finalized").lamports;
    assert_eq!(after - before, PRICE);
    assert_eq!(finalized.sol_delta(recipient), PRICE as i64);
    assert_eq!(finalized.sol_delta(order.receipt), -(PRICE as i64));
    assert!(net.read::<Ticket>(order.receipt, "finalized").claimed);
    let draw = net.snapshot(&format!("/draws/{}", order.receipt), finalized.slot, |draw| {
        draw["claim"]["signature"] == finalized.signature
    });
    assert_eq!(draw["status"], status);
    assert_eq!(draw["claim"]["recipient"], recipient.to_string());
    assert_eq!(draw["claim"]["payment"]["amount"], PRICE.to_string());
    finalized.report(
        "normal principal claim",
        json!({"receipt":order.receipt.to_string(),"recipient":recipient.to_string(),
            "indexer":status,"claimed":true,"before":before,"after":after,"delta":PRICE}),
    );
}

fn purchase(net: &Localnet) -> (Order, Ticket, Tx) {
    let order = Order::new(net, pool(), Currency::Sol, &net.admin, PRICE);
    let built = order.build(net);
    let sent = net.send(&net.buyer, &[], &built);
    let finalized = net.success(&sent.signature, "finalized");
    finalized.report("finalized purchase", json!({"receipt":order.receipt.to_string()}));
    let ticket = order.admitted(net, &finalized);
    finalized.report(
        "normal purchase balances",
        json!({"receipt":order.receipt.to_string(),"ticket":"pending","indexer":"pending",
            "buyer":net.buyer().to_string(), "buyer_delta":finalized.sol_delta(net.buyer()),
            "escrow_delta":finalized.sol_delta(order.receipt),"amount":ticket.amount,
            "deadline_slot":ticket.deadline_slot}),
    );
    (order, ticket, finalized)
}

fn configure(net: &Localnet) {
    initialize(net, false);
    seed(net);
    let configured = net.send(&net.admin, &[], &[configuration(pool(), net.admin(), KEY.public_key().0)]);
    fixed_admission(net, "ready", configured.slot, 100, false);
}

#[test]
#[ignore = "requires the item 379 loopback validator and indexer"]
fn item379_fixed_settle() {
    let net = &Localnet::from_env();
    configure(net);
    let (winner, _, request) = purchase(net);
    fixed_admission(net, "purchased", request.slot, 100, true);
    let result = relayer(net, winner.receipt, "settle");
    let signature = result["signature"].as_str().unwrap();
    let settlement = net.success(signature, "finalized");
    let ticket: Ticket = net.read(winner.receipt, "finalized");
    assert!(ticket.state == TicketState::Won);
    let owner = net.owner(ticket.asset, "finalized");
    assert_eq!(owner, net.buyer());
    assert_eq!(result["asset"], ticket.asset.to_string());
    let draw = winner.indexed(net, settlement.slot, "settled");
    assert_eq!(draw["asset"], ticket.asset.to_string());
    assert_eq!(draw["ecvrf"]["settlement"]["signature"], signature);
    settlement.report(
        "normal settle and prize delivery",
        json!({"receipt":winner.receipt.to_string(),"asset":ticket.asset.to_string(),
            "owner":owner.to_string(),"ticket":"won","indexer":"settled","sdk_retry_instruction":null,
            "settlement_signed":result["signed"],"escrow_delta":settlement.sol_delta(winner.receipt)}),
    );
    fixed_admission(net, "settled", settlement.slot, 99, false);
    claim_principal(net, &winner, net.treasury, "settled");
    println!("E2E PASS item379_fixed_settle: 3 finalized application transactions");
}

#[test]
#[ignore = "requires the item 379 loopback validator and indexer"]
fn item379_fixed_refund() {
    let net = &Localnet::from_env();
    configure(net);
    let (expired, pending, _) = purchase(net);
    net.wait_slot(pending.deadline_slot);
    relayer(net, expired.receipt, "expired");
    let refund = ix(
        DRAW,
        accounts::RefundEcvrf {
            receipt: expired.receipt,
            record: expired.record,
            inventory: Some(pool()),
            machine: None,
        },
        instruction::RefundEcvrf {},
    );
    let built = net.sdk(
        "ecvrf refund",
        json!({"receipt":expired.receipt.to_string(),"pool":pool().to_string()}),
        &[refund],
    );
    let sent = net.send(&net.admin, &[], &built);
    let refund = net.success(&sent.signature, "finalized");
    refund.report("finalized refund", json!({"receipt":expired.receipt.to_string()}));
    assert!(refund.slot >= pending.deadline_slot);
    let ticket: Ticket = net.read(expired.receipt, "finalized");
    assert!(ticket.state == TicketState::Refunded && !ticket.claimed);
    let draw = expired.indexed(net, refund.slot, "refunded");
    assert!(draw["ecvrf"]["settlement"].is_null());
    relayer(net, expired.receipt, "refunded");
    refund.report(
        "normal timeout refund",
        json!({"receipt":expired.receipt.to_string(),"ticket":"refunded","indexer":"refunded",
            "claimed":false,"deadline_slot":pending.deadline_slot,"escrow_delta":refund.sol_delta(expired.receipt)}),
    );
    fixed_admission(net, "refunded", refund.slot, 100, false);
    claim_principal(net, &expired, net.buyer(), "refunded");

    let (next, _, next_purchase) = purchase(net);
    assert_ne!(next.receipt, expired.receipt);
    fixed_admission(net, "next purchase", next_purchase.slot, 100, true);
    println!("E2E PASS item379_fixed_refund: 4 finalized application transactions");
}
