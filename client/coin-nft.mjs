import { Program } from '@anchor-lang/core';
import { deserializeAssetV1, MPL_CORE_PROGRAM_ID } from '@metaplex-foundation/mpl-core';
import { lamports, publicKey } from '@metaplex-foundation/umi';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { Buffer } from 'buffer';
import idl from './idl/coin_draw.json' with { type: 'json' };

export const programId = new PublicKey(idl.address);
export const coreProgram = new PublicKey(MPL_CORE_PROGRAM_ID);
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
export const inventoryAddress = pda(Buffer.from('inventory'));
const program = connection => new Program(idl, { connection });

export function drawAddresses(recipient, requestId) {
  if (!(requestId instanceof Uint8Array) || requestId.length !== 16) {
    throw new RangeError('Persist a 16-byte request ID for each draw');
  }
  const receipt = pda(Buffer.from('receipt'), recipient.toBuffer(), requestId);
  return { receipt, asset: pda(Buffer.from('asset'), receipt.toBuffer()) };
}

export function initializeInstruction(connection, payer) {
  return program(connection).methods.initialize().accountsStrict({
    payer, inventory: inventoryAddress, systemProgram: SystemProgram.programId,
  }).instruction();
}

export function drawInstruction(connection, recipient, requestId) {
  return program(connection).methods.draw(Array.from(requestId)).accountsStrict({
    recipient, inventory: inventoryAddress, ...drawAddresses(recipient, requestId),
    coreProgram, systemProgram: SystemProgram.programId,
  }).instruction();
}

export async function readInventory(connection) {
  const info = await connection.getAccountInfo(inventoryAddress);
  if (!info) return null;
  if (!info.owner.equals(programId)) throw new Error('Invalid inventory program');
  const { available } = program(connection).coder.accounts.decode('inventory', info.data);
  const remaining = available.toString(2).replaceAll('0', '').length;
  return { remaining, total: 32 };
}

// A receipt records the original winner. Core exposes the current holder after transfers.
export async function readDraw(connection, recipient, requestId) {
  const { receipt, asset } = drawAddresses(recipient, requestId);
  const [record, coin] = await connection.getMultipleAccountsInfo([receipt, asset]);
  if (!record && !coin) return null;
  if (!record?.owner.equals(programId)) throw new Error('Invalid draw receipt');
  const draw = program(connection).coder.accounts.decode('drawReceipt', record.data);
  if (!draw.asset.equals(asset) || !draw.recipient.equals(recipient) ||
      !Buffer.from(draw.requestId).equals(Buffer.from(requestId))) {
    throw new Error('Receipt does not match this request');
  }
  if (!coin?.owner.equals(coreProgram)) throw new Error('Core NFT is unavailable');
  const nft = deserializeAssetV1({
    publicKey: publicKey(asset.toBase58()), owner: MPL_CORE_PROGRAM_ID, data: coin.data,
    lamports: lamports(coin.lamports), executable: coin.executable,
  });
  const prefix = 'data:application/json;base64,';
  if (!nft.uri.startsWith(prefix)) throw new Error('Unexpected coin metadata URI');
  const metadata = JSON.parse(Buffer.from(nft.uri.slice(prefix.length), 'base64').toString('utf8'));
  const serial = draw.serial;
  const name = 'Luster Demo Coin V2 #' + String(serial).padStart(2, '0');
  if (serial < 1 || serial > 32 || nft.name !== name || metadata.name !== name ||
      !metadata.attributes?.some(a => a.trait_type === 'Serial' && a.value === serial) ||
      nft.updateAuthority.address !== inventoryAddress.toBase58()) {
    throw new Error('NFT metadata does not match the issued serial');
  }
  return {
    receipt: receipt.toBase58(), asset: asset.toBase58(), recipient: recipient.toBase58(),
    owner: nft.owner, serial, name, uri: nft.uri, metadata,
  };
}
