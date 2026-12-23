import type { Connection, PublicKey } from '@solana/web3.js';
import * as gacha from '../client/gacha.mjs';
import type { RelayedDraw } from './ecvrf-relayer';

type ReadDraw = (connection: Connection, options: { ticket: PublicKey }) => Promise<RelayedDraw>;

/** Read a finalized purchase through the SDK's `readEcvrfDraw`, which this branch gets from main. */
export function drawReader(connection: Connection) {
  const read = (gacha as { readEcvrfDraw?: ReadDraw }).readEcvrfDraw;
  if (!read) throw new Error('The SDK has no readEcvrfDraw yet');
  return (ticket: PublicKey) => read(connection, { ticket });
}
