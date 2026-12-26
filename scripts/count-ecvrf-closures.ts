import assert from 'node:assert/strict';
import { Connection } from '@solana/web3.js';
import clusters from '../client/clusters.json' with { type: 'json' };
import { decodeEcvrfClosures, gachaProgram, isNewerTransaction, readTransaction } from '../client/gacha.mjs';

export async function countEcvrfClosures(connection: Connection, fromSlot: number) {
  assert.ok(Number.isSafeInteger(fromSlot) && fromSlot >= 0, 'Pass the first slot to include');
  const throughSlot = await connection.getSlot('finalized');
  assert.ok(fromSlot <= throughSlot, 'The first slot is newer than finalized history');
  const firstAvailableBlock = await connection.getFirstAvailableBlock();
  assert.ok(fromSlot >= firstAvailableBlock, 'The first requested slot has been pruned');
  let count = 0;
  let before: string | undefined;
  let unreadableTransactions = 0;
  let reached = false;
  // The upgrade is in the first slot, so a history without it is incomplete.
  const checkStart = () => assert.ok(reached, 'The signature list has no transaction in the first slot');
  for (;;) {
    const page = await connection.getSignaturesForAddress(
      gachaProgram,
      { before, minContextSlot: throughSlot },
      'finalized',
    );
    for (const row of page) {
      if (row.slot < fromSlot) {
        checkStart();
        return { fromSlot, throughSlot, count, unreadableTransactions };
      }
      reached ||= row.slot === fromSlot;
      if (row.slot > throughSlot || row.err !== null) continue;
      const tx = await readTransaction(connection, row.signature).catch((error) => {
        if (isNewerTransaction(error)) return null;
        throw error;
      });
      const decoded =
        tx &&
        tx.slot === row.slot &&
        tx.transaction.signatures[0] === row.signature &&
        decodeEcvrfClosures(tx);
      if (!decoded || decoded.status === 'unknown') unreadableTransactions++;
      else count += decoded.events.length;
    }
    if (page.length < 1_000) {
      checkStart();
      return { fromSlot, throughSlot, count, unreadableTransactions };
    }
    const last = page.at(-1)?.signature;
    assert.ok(last && last !== before, 'RPC signature pagination did not advance');
    before = last;
  }
}

if (import.meta.main) {
  const [start, ...extra] = Bun.argv.slice(2);
  assert.ok(start && /^\d+$/.test(start) && !extra.length, 'Pass the first slot, and set GACHA_READ_RPC');
  const endpoint = process.env.GACHA_READ_RPC;
  assert.ok(endpoint, 'Set GACHA_READ_RPC to an archive RPC');
  try {
    const connection = new Connection(endpoint, 'finalized');
    const devnet = (await connection.getGenesisHash()) === clusters.devnet.genesisHash;
    // Only the local rehearsal has another genesis hash. Its validator listens on this address.
    if (devnet || new URL(endpoint).hostname === '127.0.0.1') {
      const counts = await countEcvrfClosures(connection, Number(start));
      console.log(JSON.stringify(counts));
      if (counts.unreadableTransactions > 0) process.exitCode = 2;
    } else {
      console.error('The RPC does not serve Devnet');
      process.exitCode = 2;
    }
  } catch {
    console.error('Could not read the requested finalized history');
    process.exitCode = 2;
  }
}
