import { Program } from '@anchor-lang/core';
import { Connection, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import assert from 'node:assert/strict';
import clusters from '../client/clusters.json' with { type: 'json' };
import idl from '../client/idl/gacha.json' with { type: 'json' };
import { gachaProgram } from '../client/gacha.mjs';
import { nativeMint } from '../client/payments.mjs';
import type { Gacha } from '../client/types/gacha';

/** Read what must be settled before an upgrade. `lastExpiry` is the newest `expires_at` of an issued quote. */
export async function upgradeReadiness(connection: Connection, lastExpiry: number) {
  const { context, value: clock } = await connection.getAccountInfoAndContext(
    SYSVAR_CLOCK_PUBKEY,
    'finalized',
  );
  assert.ok(clock, 'The RPC did not return the clock');
  // The tickets are read at this slot or later, so no purchase before the expiry can be missing.
  const coder = new Program<Gacha>(idl as Gacha, { connection }).coder.accounts;
  const [accounts, walletMinimum] = await Promise.all([
    connection.getProgramAccounts(gachaProgram, {
      commitment: 'finalized',
      minContextSlot: context.slot,
      filters: [{ memcmp: coder.memcmp('ticket') }],
    }),
    connection.getMinimumBalanceForRentExemption(0),
  ]);
  const tickets = accounts.map(({ pubkey, account }) => ({
    address: pubkey.toBase58(),
    ...coder.decode('ticket', account.data),
  }));
  const unpaid = tickets.filter(({ state, claimed }) => 'refunded' in state && !claimed);
  const unpaidRefunds = await Promise.all(
    unpaid.map(async ({ address, buyer, amount, paymentMint }) => {
      const balance = await connection.getBalance(buyer, 'finalized');
      return {
        ticket: address,
        buyer: buyer.toBase58(),
        amount: amount.toString(),
        buyerBalance: balance,
        // A payment that leaves the wallet below the minimum fails until the wallet holds more.
        belowMinimum: paymentMint.equals(nativeMint) && balance + amount.toNumber() < walletMinimum,
      };
    }),
  );
  const chainTime = Number(clock.data.readBigInt64LE(32));
  const pending = tickets.filter(({ state }) => 'pending' in state).map(({ address }) => address);
  return {
    ready: chainTime > lastExpiry && !pending.length && unpaidRefunds.every((row) => row.belowMinimum),
    slot: context.slot,
    chainTime,
    lastExpiry,
    tickets: tickets.length,
    pending,
    unpaidRefunds,
  };
}

if (import.meta.main) {
  const [lastExpiry, ...extra] = Bun.argv.slice(2);
  assert.ok(
    /^\d{10}$/.test(lastExpiry ?? '') && !extra.length,
    'Pass the newest quote expiry in Unix seconds',
  );
  const connection = new Connection(clusters.devnet.rpc, 'finalized');
  assert.equal(
    await connection.getGenesisHash(),
    clusters.devnet.genesisHash,
    'The RPC serves another cluster',
  );
  const state = await upgradeReadiness(connection, Number(lastExpiry));
  console.log(JSON.stringify(state, null, 2));
  if (!state.ready) process.exitCode = 2;
}
