import type { Payments } from './types/payments';
import { type IdlAccounts, Program } from '@anchor-lang/core';
import { MPL_CORE_PROGRAM_ID } from '@metaplex-foundation/mpl-core';
import { type Connection, PublicKey, SystemProgram } from '@solana/web3.js';
import { Buffer } from 'buffer';
import idl from './idl/payments.json' with { type: 'json' };

export const programId = new PublicKey(idl.address);
export interface SignedQuote {
  quote: Uint8Array;
  signature: Uint8Array;
  quoteSigner: PublicKey;
  tokenProgram?: PublicKey;
}
interface QuoteFields {
  buyer: PublicKey;
  mint: PublicKey;
  amount: number | bigint;
  treasury: PublicKey;
  expiresAt: number | bigint;
  requestId: Uint8Array;
}
export const coreProgram = new PublicKey(MPL_CORE_PROGRAM_ID);
const pda = (...seeds: Uint8Array[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];
export const paidConfigAddress = pda(Buffer.from('paid-config'));
export const nativeMint = new PublicKey('So11111111111111111111111111111111111111112');
const associatedTokenProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const upgradeableLoader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const program = (connection: Connection) => new Program<Payments>(idl, { connection });

export const QUOTE_LENGTH = 168;
const QUOTE_TAG = Buffer.from('LUSQUOTE');

function requestBytes(requestId: Uint8Array) {
  if (!(requestId instanceof Uint8Array) || requestId.length !== 16) {
    throw new RangeError('Persist a 16-byte request ID for each draw');
  }
  return requestId;
}

export function associatedTokenAddress(owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()],
    associatedTokenProgram,
  )[0];
}

/**
 * Serializes the 168-byte quote that the quote key signs. Integers are little-endian.
 * [0..8] "LUSQUOTE", [8..40] program, [40..72] buyer, [72..104] mint, [104..112] amount u64,
 * [112..144] treasury wallet, [144..152] expiresAt i64 unix seconds, [152..168] requestId.
 */
export function encodeQuote(
  program: PublicKey,
  { buyer, mint, amount, treasury, expiresAt, requestId }: QuoteFields,
) {
  const out = Buffer.alloc(QUOTE_LENGTH);
  QUOTE_TAG.copy(out, 0);
  program.toBuffer().copy(out, 8);
  buyer.toBuffer().copy(out, 40);
  mint.toBuffer().copy(out, 72);
  out.writeBigUInt64LE(BigInt(amount), 104);
  treasury.toBuffer().copy(out, 112);
  out.writeBigInt64LE(BigInt(expiresAt), 144);
  Buffer.from(requestBytes(requestId)).copy(out, 152);
  return out;
}

export function decodeQuote(bytes: Uint8Array) {
  const b = Buffer.from(bytes);
  if (b.length !== QUOTE_LENGTH || !b.subarray(0, 8).equals(QUOTE_TAG)) throw new Error('Malformed quote');
  const key = (at: number) => new PublicKey(b.subarray(at, at + 32));
  return {
    program: key(8),
    buyer: key(40),
    mint: key(72),
    amount: b.readBigUInt64LE(104),
    treasury: key(112),
    expiresAt: b.readBigInt64LE(144),
    requestId: new Uint8Array(b.subarray(152, 168)),
  };
}

export async function initializePaidInstruction(
  connection: Connection,
  admin: PublicKey,
  quoteSigner: PublicKey,
  treasury: PublicKey,
) {
  return program(connection)
    .methods.initializePaid(quoteSigner, treasury)
    .accountsStrict({
      admin,
      config: paidConfigAddress,
      program: programId,
      programData: PublicKey.findProgramAddressSync([programId.toBuffer()], upgradeableLoader)[0],
      systemProgram: SystemProgram.programId,
    })
    .instruction();
}

export function updatePaidConfigInstruction(
  connection: Connection,
  admin: PublicKey,
  quoteSigner: PublicKey,
  treasury: PublicKey,
) {
  return program(connection)
    .methods.updatePaidConfig(quoteSigner, treasury)
    .accountsStrict({
      admin,
      config: paidConfigAddress,
    })
    .instruction();
}

export async function readPaidConfig(connection: Connection) {
  const info = await connection.getAccountInfo(paidConfigAddress);
  if (!info) return null;
  if (!info.owner.equals(programId)) throw new Error('Invalid paid config program');
  return program(connection).coder.accounts.decode<IdlAccounts<Payments>['paidConfig']>(
    'paidConfig',
    info.data,
  );
}
