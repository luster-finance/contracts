import type { CoinDraw } from './types/coin_draw';
import { type IdlAccounts, Program } from '@anchor-lang/core';
import { deserializeAssetV1, MPL_CORE_PROGRAM_ID } from '@metaplex-foundation/mpl-core';
import { lamports, publicKey } from '@metaplex-foundation/umi';
import {
  type Connection,
  Ed25519Program,
  PublicKey,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
} from '@solana/web3.js';
import { Buffer } from 'buffer';
import idl from './idl/coin_draw.json' with { type: 'json' };

export const programId = new PublicKey(idl.address);
export const nftIssuer = new PublicKey('4DKuZt1wUe9Y3scQh5MiC21jbk546FzGmfcJAAcPTkh8');
type Issuance = 'nft-program';
function issuerAccounts(issuance?: Issuance) {
  return issuance === 'nft-program' ? [{ pubkey: nftIssuer, isSigner: false, isWritable: false }] : [];
}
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
export const inventoryAddress = pda(Buffer.from('inventory'));
export const paidInventoryAddress = pda(Buffer.from('paid-inventory'));
export const paidConfigAddress = pda(Buffer.from('paid-config'));
export const nativeMint = new PublicKey('So11111111111111111111111111111111111111112');
const associatedTokenProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const loaderV3 = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const program = (connection: Connection) => new Program<CoinDraw>(idl, { connection });

export function drawAddresses(recipient: PublicKey, requestId: Uint8Array) {
  if (!(requestId instanceof Uint8Array) || requestId.length !== 16) {
    throw new RangeError('Persist a 16-byte request ID for each draw');
  }
  const receipt = pda(Buffer.from('receipt'), recipient.toBuffer(), requestId);
  return { receipt, asset: pda(Buffer.from('asset'), receipt.toBuffer()) };
}

export function initializeInstruction(connection: Connection, payer: PublicKey) {
  return program(connection)
    .methods.initialize()
    .accountsStrict({
      payer,
      inventory: inventoryAddress,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
}

export function drawInstruction(
  connection: Connection,
  recipient: PublicKey,
  requestId: Uint8Array,
  issuance?: Issuance,
) {
  return program(connection)
    .methods.draw(Array.from(requestId))
    .accountsStrict({
      recipient,
      inventory: inventoryAddress,
      ...drawAddresses(recipient, requestId),
      coreProgram,
      systemProgram: SystemProgram.programId,
    })
    .remainingAccounts(issuerAccounts(issuance))
    .instruction();
}

export async function readInventory(connection: Connection, address = inventoryAddress) {
  const info = await connection.getAccountInfo(address);
  if (!info) return null;
  if (!info.owner.equals(programId)) throw new Error('Invalid inventory program');
  const { available } = program(connection).coder.accounts.decode<IdlAccounts<CoinDraw>['inventory']>(
    'inventory',
    info.data,
  );
  const remaining = available.toString(2).replaceAll('0', '').length;
  return { remaining, total: 32 };
}

async function readCoin(
  connection: Connection,
  {
    receipt,
    asset,
    recipient,
    requestId,
  }: { receipt: PublicKey; asset: PublicKey; recipient: PublicKey; requestId: Uint8Array },
  kind: {
    account: 'drawReceipt' | 'paidReceipt';
    holder: 'recipient' | 'buyer';
    name: string;
    inventory: PublicKey;
  },
) {
  const [record, coin] = await connection.getMultipleAccountsInfo([receipt, asset]);
  if (!record && !coin) return null;
  if (!record?.owner.equals(programId)) throw new Error('Invalid draw receipt');
  const draw = program(connection).coder.accounts.decode(kind.account, record.data);
  if (
    !draw.asset.equals(asset) ||
    !draw[kind.holder].equals(recipient) ||
    !Buffer.from(draw.requestId).equals(Buffer.from(requestId))
  ) {
    throw new Error('Receipt does not match this request');
  }
  if (!coin?.owner.equals(coreProgram)) throw new Error('Core NFT is unavailable');
  const nft = deserializeAssetV1({
    publicKey: publicKey(asset.toBase58()),
    owner: MPL_CORE_PROGRAM_ID,
    data: coin.data,
    lamports: lamports(coin.lamports),
    executable: coin.executable,
  });
  const prefix = 'data:application/json;base64,';
  if (!nft.uri.startsWith(prefix)) throw new Error('Unexpected coin metadata URI');
  const metadata: {
    name: string;
    category: string;
    image: string;
    attributes: { trait_type: string; value: string | number }[];
  } = JSON.parse(Buffer.from(nft.uri.slice(prefix.length), 'base64').toString('utf8'));
  const serial = draw.serial;
  const name = kind.name + ' #' + String(serial).padStart(2, '0');
  if (
    serial < 1 ||
    serial > 32 ||
    nft.name !== name ||
    metadata.name !== name ||
    !metadata.attributes?.some((a) => a.trait_type === 'Serial' && a.value === serial) ||
    nft.updateAuthority.address !== kind.inventory.toBase58()
  ) {
    throw new Error('NFT metadata does not match the issued serial');
  }
  return {
    receipt: receipt.toBase58(),
    asset: asset.toBase58(),
    recipient: recipient.toBase58(),
    owner: nft.owner,
    serial,
    name,
    uri: nft.uri,
    metadata,
    draw,
  };
}

// A receipt records the original winner. Core exposes the current holder after transfers.
export async function readDraw(connection: Connection, recipient: PublicKey, requestId: Uint8Array) {
  const coin = await readCoin(
    connection,
    { ...drawAddresses(recipient, requestId), recipient, requestId },
    {
      account: 'drawReceipt',
      holder: 'recipient',
      name: 'Luster Demo Coin V2',
      inventory: inventoryAddress,
    },
  );
  if (!coin) return null;
  const { draw: _draw, ...rest } = coin;
  return rest;
}

// ---- Paid draw (LUS-35) ----

export const QUOTE_LENGTH = 168;
const QUOTE_TAG = Buffer.from('LUSQUOT1');

function requestBytes(requestId: Uint8Array) {
  if (!(requestId instanceof Uint8Array) || requestId.length !== 16) {
    throw new RangeError('Persist a 16-byte request ID for each draw');
  }
  return requestId;
}

export function paidDrawAddresses(buyer: PublicKey, requestId: Uint8Array) {
  const receipt = pda(Buffer.from('paid-receipt'), buyer.toBuffer(), requestBytes(requestId));
  return { receipt, asset: pda(Buffer.from('asset'), receipt.toBuffer()) };
}

export function associatedTokenAddress(owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()],
    associatedTokenProgram,
  )[0];
}

/**
 * Serializes the 168-byte quote that the quote key signs. Integers are little-endian.
 * [0..8] "LUSQUOT1", [8..40] program, [40..72] buyer, [72..104] mint, [104..112] amount u64,
 * [112..144] treasury wallet, [144..152] expiresAt i64 unix seconds, [152..168] requestId.
 */
export function encodeQuote({ buyer, mint, amount, treasury, expiresAt, requestId }: QuoteFields) {
  const out = Buffer.alloc(QUOTE_LENGTH);
  QUOTE_TAG.copy(out, 0);
  programId.toBuffer().copy(out, 8);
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
      inventory: paidInventoryAddress,
      program: programId,
      programData: PublicKey.findProgramAddressSync([programId.toBuffer()], loaderV3)[0],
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
  return program(connection).coder.accounts.decode<IdlAccounts<CoinDraw>['paidConfig']>(
    'paidConfig',
    info.data,
  );
}

/**
 * Returns [Ed25519 verification, draw_paid]. Send both in this order in one transaction.
 * `signature` is the quote key's 64-byte Ed25519 signature over `quote`.
 * For SPL quotes pass `tokenProgram` (Token or Token-2022) that owns the mint.
 */
export async function drawPaidInstructions(
  connection: Connection,
  { quote, signature, quoteSigner, tokenProgram, issuance }: SignedQuote & { issuance?: Issuance },
) {
  const q = decodeQuote(quote);
  const verify = Ed25519Program.createInstructionWithPublicKey({
    publicKey: quoteSigner.toBytes(),
    message: Buffer.from(quote),
    signature: Buffer.from(signature),
  });
  const spl = !q.mint.equals(nativeMint);
  if (spl && !tokenProgram) throw new Error('SPL quotes need the mint token program');
  const draw = await program(connection)
    .methods.drawPaid(Array.from(q.requestId), Buffer.from(quote))
    .accountsStrict({
      buyer: q.buyer,
      config: paidConfigAddress,
      inventory: paidInventoryAddress,
      ...paidDrawAddresses(q.buyer, q.requestId),
      treasury: q.treasury,
      paymentMint: spl ? q.mint : null,
      buyerToken: spl ? associatedTokenAddress(q.buyer, q.mint, tokenProgram!) : null,
      treasuryToken: spl ? associatedTokenAddress(q.treasury, q.mint, tokenProgram!) : null,
      tokenProgram: spl ? tokenProgram! : null,
      instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      coreProgram,
      systemProgram: SystemProgram.programId,
    })
    .remainingAccounts(issuerAccounts(issuance))
    .instruction();
  return [verify, draw] as const;
}

/** Returns the confirmed paid draw for this buyer and request, or null. Check it before charging again. */
export async function readPaidDraw(connection: Connection, buyer: PublicKey, requestId: Uint8Array) {
  const coin = await readCoin(
    connection,
    { ...paidDrawAddresses(buyer, requestId), recipient: buyer, requestId },
    {
      account: 'paidReceipt',
      holder: 'buyer',
      name: 'Luster Demo Coin V2 Paid',
      inventory: paidInventoryAddress,
    },
  );
  if (!coin) return null;
  const { draw, ...rest } = coin;
  return { ...rest, paymentMint: draw.paymentMint.toBase58(), amount: BigInt(draw.amount.toString()) };
}
