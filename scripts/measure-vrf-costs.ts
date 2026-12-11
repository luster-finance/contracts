import { ComputeBudgetProgram, Connection, Ed25519Program } from '@solana/web3.js';
import { z } from 'zod';

const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;
const transactionCase = z.object({
  case: z.string().min(1),
  signature: z.string().min(1),
  oracleFee: z.object({ recipient: z.string(), otherDeltaLamports: z.number().int().default(0) }).nullable(),
  rentAccounts: z
    .array(z.object({ address: z.string(), principalDeltaLamports: z.number().int().optional() }))
    .default([]),
});

export async function measureVrfTransaction(
  connection: Connection,
  measured: z.output<typeof transactionCase>,
) {
  const transaction = await connection.getTransaction(measured.signature, {
    commitment: 'finalized',
    maxSupportedTransactionVersion: 0,
  });
  if (!transaction?.meta) throw new Error(`Missing finalized transaction ${measured.signature}`);
  const {
    meta,
    slot,
    transaction: { message },
  } = transaction;
  const keys = message.getAccountKeys({ accountKeysFromLookups: meta.loadedAddresses });
  const delta = (address: string) => {
    for (let index = 0; index < keys.length; index++) {
      if (keys.get(index)?.toBase58() === address) {
        const before = meta.preBalances[index];
        const after = meta.postBalances[index];
        if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after)) {
          throw new Error(`Balance precision lost for ${address}`);
        }
        return BigInt(after) - BigInt(before);
      }
    }
    throw new Error(`Account ${address} missing from ${measured.signature}`);
  };

  let units: number | undefined;
  let microLamports = 0n;
  let ed25519Signatures = 0;
  for (const { programIdIndex, data } of message.compiledInstructions) {
    const program = keys.get(programIdIndex);
    const instruction = Buffer.from(data);
    if (program?.equals(Ed25519Program.programId)) ed25519Signatures += instruction.readUInt8(0);
    if (!program?.equals(ComputeBudgetProgram.programId)) continue;
    if (instruction[0] === 2) units = instruction.readUInt32LE(1);
    if (instruction[0] === 3) microLamports = instruction.readBigUInt64LE(1);
  }
  if (microLamports > 0n && units === undefined) {
    throw new Error('Use the same explicit compute-unit limit for priced transactions in each route');
  }
  const computeUnitLimit = units === undefined ? undefined : Math.min(units, MAX_COMPUTE_UNIT_LIMIT);
  const priority = (BigInt(computeUnitLimit ?? 0) * microLamports + 999_999n) / 1_000_000n;
  const signatureFee = BigInt(meta.fee) - priority;
  if (signatureFee < 0n) throw new Error('Priority fee exceeds observed transaction fee');
  const rent = measured.rentAccounts.map(({ address, principalDeltaLamports = 0 }) => {
    const lamports = delta(address) - BigInt(principalDeltaLamports);
    return {
      address,
      charged: lamports > 0n ? Number(lamports) : 0,
      returned: lamports < 0n ? Number(-lamports) : 0,
    };
  });
  const oracleFee = measured.oracleFee
    ? Number(delta(measured.oracleFee.recipient) - BigInt(measured.oracleFee.otherDeltaLamports))
    : 0;
  return {
    case: measured.case,
    signature: measured.signature,
    slot,
    error: meta.err,
    transactionSignatures: message.header.numRequiredSignatures,
    ed25519Signatures,
    feeLamports: meta.fee,
    signatureFeeLamports: Number(signatureFee),
    priorityFeeLamports: Number(priority),
    computeUnitLimit,
    computeUnitPriceMicroLamports: microLamports.toString(),
    computeUnitsConsumed: meta.computeUnitsConsumed,
    oracleFeeLamports: oracleFee,
    rent,
  };
}

const testRecord = z.object({
  case: z.string(),
  signature: z.string(),
  observed: z.object({
    receipt: z.string(),
    mint: z.string().optional(),
    principal: z.number().optional(),
    queue: z.string().optional(),
    result: z.string().optional(),
    record: z.string().optional(),
    registry: z.string().nullish(),
    escrow: z.string().nullish(),
    rejected_replay: z.string().nullish(),
  }),
});

function transactionCasesFromTestLog(log: string) {
  const cases: z.output<typeof transactionCase>[] = [];
  for (const line of log.split('\n').filter((line) => line.startsWith('{'))) {
    const parsed = testRecord.safeParse(JSON.parse(line));
    if (!parsed.success) continue;
    const { case: name, signature, observed: o } = parsed.data;
    const principal = o.mint === 'So11111111111111111111111111111111111111112' ? o.principal : 0;
    const rentAccounts: z.output<typeof transactionCase>['rentAccounts'] = [];
    switch (name) {
      case 'ECVRF purchase':
      case 'MagicBlock purchase': {
        const address = o.record ?? o.result;
        if (!address) throw new Error('Missing randomness account');
        rentAccounts.push({ address: o.receipt, principalDeltaLamports: principal }, { address });
        break;
      }
      case 'ECVRF atomic proof and delivery':
      case 'MagicBlock prize delivery':
        if (o.registry) rentAccounts.push({ address: o.registry });
        break;
      case 'principal refund':
      case 'proceeds claim':
        rentAccounts.push({ address: o.receipt, principalDeltaLamports: -(principal ?? 0) });
        if (o.escrow) rentAccounts.push({ address: o.escrow });
        break;
      case 'official MagicBlock callback':
      case 'MagicBlock refund marked':
      case 'ECVRF timeout refund':
      case 'ECVRF invalid proof attempt':
      case 'ECVRF settlement replay':
        break;
      default:
        continue;
    }
    cases.push({
      case: name + ' ' + o.receipt,
      signature,
      rentAccounts,
      oracleFee: o.queue
        ? {
            recipient: o.queue,
            otherDeltaLamports: 0,
          }
        : null,
    });
    if (o.rejected_replay)
      cases.push({
        case: name + ' replay ' + o.receipt,
        signature: o.rejected_replay,
        rentAccounts: [],
        oracleFee: null,
      });
  }
  if (!cases.length) throw new Error('No draw transaction cases in localnet test log');
  return cases;
}

if (import.meta.main) {
  const [argument, logPath] = Bun.argv.slice(2);
  const url = new URL(process.env.ANCHOR_PROVIDER_URL ?? 'http://127.0.0.1:19899');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) {
    throw new Error('Use the local validator RPC');
  }
  const connection = new Connection(url.origin, 'finalized');
  const cases =
    argument === '--test-log'
      ? transactionCasesFromTestLog(await Bun.file(logPath).text())
      : z
          .array(transactionCase)
          .min(1)
          .parse(await Bun.file(argument).json());
  for (const measured of cases)
    console.log(JSON.stringify(await measureVrfTransaction(connection, measured)));
}
