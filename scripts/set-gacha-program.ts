import assert from 'node:assert/strict';
import { readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { proveVRF, publicKeyFromSeed, verifyVRF, vrfProofToHash } from '@collectorcrypt/ecvrf';
import { PublicKey } from '@solana/web3.js';
import { digest, replayMachineDraw, selectSerial } from '../client/gacha.mjs';

// Move the Gacha source, IDL and synthetic proofs to one program ID. The recorded demo keeps its own files.
const recorded = '23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf';
const contractFixture = 'tests/fixtures/ecvrf-contract.json';
// RFC 8032 section 7.1, test 1. The RFC publishes this seed, so it must never secure a real pool.
const fixtureSeed = Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex');
const fixtureMachine = 8n;

const [argument, ...extra] = process.argv.slice(2);
assert.ok(argument && !extra.length, 'Usage: set-gacha-program.ts <program ID>');
const program = new PublicKey(argument);
const next = program.toBase58();
assert.equal(next, argument, 'Pass the program ID in canonical base58');
assert.ok(PublicKey.isOnCurve(program.toBytes()), 'A program keypair has an address on the curve');
assert.notEqual(next, recorded, 'The recorded demo program must not be replaced');

/** A file that stays is named here, so that it never hides the error that led to the removal. */
const remove = (path: string) => {
  try {
    rmSync(path, { force: true });
  } catch (error) {
    console.error(`Could not remove ${path}. Delete it by hand. ${error}`);
  }
};

// One run at a time, from the first read to the last write. The lock is a symbolic link, because creating one stores its
// text in the same step. A lock that a killed run left stays, because that run may have changed some of the files.
const lock = '.set-gacha-program.lock';
const has = (error: unknown, code: string) => (error as NodeJS.ErrnoException).code === code;
try {
  symlinkSync(`${process.pid}:${next}`, lock);
} catch (error) {
  if (!has(error, 'EEXIST')) throw error;
  let owner: string;
  try {
    owner = readlinkSync(lock);
  } catch (gone) {
    if (!has(gone, 'ENOENT')) throw gone;
    throw new Error('Nothing was changed. The earlier run ended just now. Run this again');
  }
  const [holder, target] = owner.split(':');
  throw new Error(
    `Nothing was changed, because process ${holder}, which sets ${target}, holds ${lock}. Wait for it to end. If \`ps -p ${holder} -o args=\` does not show set-gacha-program, that run was killed: in git diff, undo only the changes that put in ${target} and keep every other change, then delete ${lock} and run this again`,
  );
}
process.once('exit', () => remove(lock));

const current: string = JSON.parse(readFileSync('client/idl/gacha.json', 'utf8')).address;
const targets: [path: string, count: number, around: (id: string) => string][] = [
  ['programs/gacha/src/lib.rs', 1, (id) => `declare_id!("${id}");`],
  ['Anchor.toml', 2, (id) => `gacha = "${id}"`],
  ['client/idl/gacha.json', 3, (id) => `"address": "${id}"`],
  ['client/types/gacha.ts', 3, (id) => `"address": "${id}"`],
  ['docs/TECHNOLOGY.md', 1, (id) => `| Gacha | \`${id}\` |`],
];
const edits = targets.map(([path, count, around]) => {
  const parts = readFileSync(path, 'utf8').split(around(current));
  assert.equal(parts.length - 1, count, `${path}: expected ${count} uses of ${current}`);
  return [path, parts.join(around(next))] as const;
});

const hex = (value: string) => Buffer.from(value, 'hex');
const key = (value: string) => new PublicKey(value).toBytes();
const le64 = (value: string | bigint) => {
  const encoded = Buffer.alloc(8);
  encoded.writeBigUInt64LE(BigInt(value));
  return encoded;
};
const pda = (...seeds: (string | Uint8Array)[]) =>
  PublicKey.findProgramAddressSync(
    seeds.map((seed) => Buffer.from(seed)),
    program,
  )[0].toBase58();
const flipFirstByte = (value: string) => {
  const changed = hex(value);
  changed[0] ^= 1;
  return changed.toString('hex');
};

type Terms = {
  replayRule: string;
  kind: string;
  deployment: string;
  buyer: string;
  nonce: string;
  publicKey: string;
  proceeds: string;
  poolMint: string;
  poolPrice: string;
  amount: string;
  currency: string;
  timeout: string;
  acceptedSlot: string;
  quoteExpiresAt: string;
  masks: string[];
  weights: number[];
  snapshot: string;
  slotHash: string;
};
type Draw = Terms & { asset: string; invalid: Record<string, string> };

/** Recompute every value that depends on the program ID. The buyer, terms, stock and slot hash stay. */
function rebuild(draw: Draw) {
  assert.equal(draw.replayRule, 'ecvrf-2', 'Apply this after the admission slot hash change');
  assert.equal(Buffer.from(publicKeyFromSeed(fixtureSeed)).toString('hex'), draw.publicKey);
  const fixed = draw.kind === 'inventory';
  const pool = fixed ? pda('pool') : pda('machine', le64(fixtureMachine));
  const ticket = pda('ticket', key(pool), key(draw.buyer), hex(draw.nonce));
  const binding = digest(
    'luster/gacha/ecvrf/quote/1',
    program.toBytes(),
    hex(draw.deployment),
    key(pool),
    key(ticket),
    key(draw.buyer),
    hex(draw.nonce),
    hex(draw.publicKey),
    hex(draw.snapshot),
    key(draw.proceeds),
    le64(draw.timeout),
    key(draw.poolMint),
    le64(draw.poolPrice),
  );
  const quote = Buffer.concat([
    Buffer.from('LUSQUOTE'),
    program.toBytes(),
    key(draw.buyer),
    key(draw.currency),
    le64(draw.amount),
    key(ticket),
    le64(draw.quoteExpiresAt),
    binding.subarray(0, 16),
  ]);
  const quoteDigest = digest(quote);
  const seed = digest('luster/gacha/ecvrf/admission/2', binding, quoteDigest, le64(draw.acceptedSlot));
  const input = digest('luster/gacha/ecvrf/input/2', seed, hex(draw.slotHash));
  const proof = Buffer.from(proveVRF(fixtureSeed, input).proof);
  assert.ok(verifyVRF(hex(draw.publicKey), input, proof));
  const output = Buffer.from(vrfProofToHash(proof));
  const selection = digest('luster/gacha/ecvrf/selection/1', output);
  const { tier, position } = fixed
    ? { tier: 0, position: selectSerial(selection, BigInt(draw.masks[0])) }
    : replayMachineDraw(selection, { availableBefore: draw.masks.map(BigInt), weights: draw.weights });
  const prize = fixed
    ? pda('coin', Uint8Array.of(position))
    : pda('prize', key(pool), Uint8Array.of(tier), Uint8Array.of(position));
  const asset = fixed ? prize : draw.asset;
  const commitment = digest(
    'luster/gacha/ecvrf/commit/2',
    program.toBytes(),
    hex(draw.deployment),
    key(pool),
    key(ticket),
    hex(draw.publicKey),
    input,
    hex(draw.snapshot),
    proof,
    output,
    [tier],
    [position],
    key(asset),
  );
  const rebuilt: Draw & Record<string, unknown> = {
    ...draw,
    program: next,
    pool,
    ticket,
    quote: quote.toString('hex'),
    quoteBinding: binding.toString('hex'),
    quoteDigest: quoteDigest.toString('hex'),
    seed: seed.toString('hex'),
    input: input.toString('hex'),
    proof: proof.toString('hex'),
    output: output.toString('hex'),
    tier,
    position,
    prize,
    asset,
    commitment: commitment.toString('hex'),
  };
  const invalid = Object.fromEntries(
    Object.entries(draw.invalid).map(([field, value]) => [
      field,
      ['asset', 'acceptedSlot'].includes(field) ? value : flipFirstByte(String(rebuilt[field])),
    ]),
  );
  return { ...rebuilt, invalid };
}

const draws: Draw[] = JSON.parse(readFileSync(contractFixture, 'utf8'));
edits.push([contractFixture, JSON.stringify(draws.map(rebuild), null, 2) + '\n']);

// Every input has been checked before the first write, and a failed write leaves the tracked files as they were.
let replaced = 0;
try {
  for (const [path, contents] of edits) writeFileSync(path + '.tmp', contents);
  for (const [path] of edits) {
    renameSync(path + '.tmp', path);
    replaced++;
  }
} catch (error) {
  for (const [path] of edits) remove(path + '.tmp');
  if (replaced)
    console.error(
      `${replaced} of ${edits.length} files already have the new program ID. Compare them with git diff and restore them before the next run.`,
    );
  throw error;
}
console.log(`Gacha program ID: ${current} -> ${next}`);
console.log(edits.map(([path]) => `  ${path}`).join('\n'));
