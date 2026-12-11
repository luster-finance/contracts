import assert from 'node:assert/strict';
import { Program } from '@anchor-lang/core';
import { Connection } from '@solana/web3.js';
import idl from '../client/idl/inventory_draw.json';
import { magicResultAddress, poolAddress } from '../client/inventory-draw.mjs';
import type { InventoryDraw } from '../client/types/inventory_draw';

const rpc = new URL(process.env.ANCHOR_PROVIDER_URL!);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(rpc.hostname), 'Use the local validator');
const connection = new Connection(rpc.href, 'finalized');
const program = new Program<InventoryDraw>(idl, { connection });
const [pool, tickets] = await Promise.all([
  program.account.pool.fetch(poolAddress, 'finalized'),
  program.account.ticket.all(),
]);
const queued = pool.queue.slice(pool.settled);
const unclaimed = tickets.filter(
  ({ publicKey, account }) => account.randomness.equals(magicResultAddress(publicKey)) && !account.claimed,
);
console.log(
  JSON.stringify({
    fixedReservations: queued.map((key) => key.toBase58()),
    pendingOrUnclaimedMagicTickets: unclaimed.map((t) => t.publicKey.toBase58()),
  }),
);
if (queued.length || unclaimed.length) process.exitCode = 1;
