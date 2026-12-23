import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { publicKeyFromSeed } from '@collectorcrypt/ecvrf';
import { ed25519 } from '@noble/curves/ed25519';
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  type TransactionInstruction,
} from '@solana/web3.js';
import {
  configureEcvrfInstruction,
  digest,
  encodeEcvrfQuote,
  initializeInventory,
  inventorySize,
  machineTicket,
  poolAddress,
  readEcvrfDraw,
  readPool,
  requestEcvrfInstructions,
  seedInstruction,
} from '../client/gacha.mjs';
import { initializePaidInstruction, nativeMint } from '../client/payments.mjs';
import { openSqliteHost } from '../settler/sqlite-host';
import { createPoolStore } from '../settler/store';
import { connectEcvrfChain, connectRpc, type RelayerChain } from './ecvrf-relayer';
import { createEcvrfSettler } from './ecvrf-settler';
import { createEcvrfWatch } from './ecvrf-watch';
import { startFaultRpc } from './fault-rpc';
import { conditions, remaining, report, type ConditionName, type Result, type Row } from './settlement-slots';

const INTERVAL_MS = 3_000;
const PRICE = 120_000;
const DEPLOYMENT = 'a1'.repeat(32);
const PURCHASE_TIMEOUT_MS = 180_000;

type Observed = Pick<Row, 'readable' | 'built' | 'firstSend' | 'sends' | 'transactions'>;

/**
 * Send with a blockhash of its own. web3.js reuses one for 30 seconds, and with short slots that is longer
 * than its 150 blocks. An error therefore means that the transaction did not land.
 */
async function sendFresh(connection: Connection, transaction: Transaction, signer: Keypair) {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  transaction.recentBlockhash = blockhash;
  transaction.lastValidBlockHeight = lastValidBlockHeight;
  transaction.feePayer = signer.publicKey;
  transaction.sign(signer);
  // A preflight failure throws here, before the transaction is sent.
  const signature = await connection.sendRawTransaction(transaction.serialize(), {
    preflightCommitment: 'confirmed',
  });
  for (;;) {
    // The height is read first, so a missing status after it is final.
    const height = await connection.getBlockHeight('confirmed');
    const { value } = await connection.getSignatureStatus(signature);
    if (value?.err) throw new Error(`Transaction failed: ${JSON.stringify(value.err)}`);
    if (value && value.confirmationStatus !== 'processed') return value.slot;
    if (!value && height > lastValidBlockHeight) throw new Error('Transaction expired without landing');
    await sleep(100);
  }
}

/** Sample both slots faster than they change, independently of the settler's connection. */
function sampleSlots(connection: Connection) {
  const started = performance.now();
  const samples: { at: number; processed: number; finalized: number }[] = [];
  let running = true;
  const done = (async () => {
    while (running) {
      const [processed, finalized] = await Promise.all([
        connection.getSlot('processed'),
        connection.getSlot('finalized'),
      ]);
      const last = samples.at(-1);
      if (last?.processed !== processed || last.finalized !== finalized)
        samples.push({ at: performance.now() - started, processed, finalized });
      await sleep(40);
    }
  })();
  return {
    now: () => samples.at(-1)?.processed ?? null,
    /** The processed slot when the finalized slot first reached `slot`. */
    whenFinalized: (slot: number) => samples.find(({ finalized }) => finalized >= slot)?.processed ?? null,
    /** The processed slot in the last sample before that. */
    beforeFinalized: (slot: number) =>
      samples.findLast(({ finalized }) => finalized < slot)?.processed ?? null,
    /** Milliseconds between the first samples that reached two slots. */
    elapsed(from: number, to: number) {
      const at = (slot: number) => samples.find(({ processed }) => processed >= slot)?.at;
      const [start, end] = [at(from), at(to)];
      return start === undefined || end === undefined ? null : end - start;
    },
    slotMs() {
      const [first, last] = [samples[0], samples.at(-1)!];
      return (last.at - first.at) / (last.processed - first.processed);
    },
    async stop() {
      running = false;
      await done;
    },
  };
}

/** Transfers in every block and one spinning process for every two cores. */
function startLoad(connection: Connection, payer: Keypair) {
  const burners: ChildProcess[] = Array.from({ length: Math.ceil(availableParallelism() / 2) }, () =>
    spawn(process.execPath, ['-e', 'for (;;) Math.sqrt(Math.random())'], { stdio: 'ignore' }),
  );
  let running = true;
  let lamports = 0;
  let recent = { blockhash: '', at: 0 };
  async function blockhash() {
    if (Date.now() - recent.at > 5_000)
      recent = { blockhash: (await connection.getLatestBlockhash('confirmed')).blockhash, at: Date.now() };
    return recent.blockhash;
  }
  const lanes = Array.from({ length: 8 }, async () => {
    while (running) {
      const transfer = SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: payer.publicKey,
        // A different amount makes every transaction unique within one blockhash.
        lamports: ++lamports,
      });
      try {
        const transaction = new Transaction({
          feePayer: payer.publicKey,
          recentBlockhash: await blockhash(),
        }).add(transfer);
        transaction.sign(payer);
        await connection.sendRawTransaction(transaction.serialize(), { skipPreflight: true });
      } catch {
        await sleep(100);
      }
      await sleep(20);
    }
  });
  return async () => {
    running = false;
    burners.forEach((burner) => burner.kill());
    await Promise.all(lanes);
  };
}

async function prepare(connection: Connection, admin: Keypair, proverSeed: Uint8Array, quoteKey: Uint8Array) {
  const send = (...instructions: TransactionInstruction[]) =>
    sendFresh(
      connection,
      new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), ...instructions),
      admin,
    );
  const { publicKey } = admin;
  const signer = Keypair.fromSeed(quoteKey).publicKey;
  await send(await initializePaidInstruction(connection, publicKey, signer, publicKey));
  await send(await initializeInventory(connection, publicKey));
  for (let serial = 1; serial <= inventorySize; serial += 2)
    await send(
      ...(await Promise.all(
        [serial, serial + 1].map((n) =>
          seedInstruction(connection, publicKey, n, `Coin ${n}`, digest(String(n))),
        ),
      )),
    );
  const vrfKey = Buffer.from(publicKeyFromSeed(proverSeed)).toString('hex');
  await send(await configureEcvrfInstruction(connection, publicKey, poolAddress, DEPLOYMENT, vrfKey));
}

/** The settler and its watch, on the same store that the worker uses. It stands in for a Durable Object. */
function startHost(database: string, chain: RelayerChain) {
  const store = createPoolStore(openSqliteHost(database));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let next: number | null = null;
  let alive = true;
  const clock = { now: () => Date.now() };
  const settler = createEcvrfSettler({
    store: store.settlement,
    chain,
    clock,
    limits: {
      maxSameFailures: 3,
      maxRebuildsAfterLanding: 1,
      retryDelayMs: 10_000,
      haltedCheckMs: 600_000,
      unsupportedCheckMs: 3_600_000,
    },
    report: (event) => console.error(JSON.stringify(event)),
  });
  const watch = createEcvrfWatch({
    clock,
    intervalMs: INTERVAL_MS,
    slowIntervalMs: INTERVAL_MS,
    alarm: {
      next: async () => next,
      async set(at) {
        if (!alive) return;
        if (timer) clearTimeout(timer);
        next = at;
        timer = setTimeout(() => {
          next = null;
          void watch.wake().catch(() => console.error('pass failed'));
        }, at - Date.now());
      },
      async clear() {},
    },
    store: { watchUntil: async () => Number.MAX_SAFE_INTEGER, extendWatch: async () => {} },
    settler: {
      advanceAll: async () => {
        await settler.advanceAll();
        return true;
      },
      recover: async () => true,
    },
    checkAll: async () => {},
    hasWork: async () => true,
    queueHead: () => chain.queueHead(),
    background: () => {},
  });
  return {
    store,
    start: () => watch.start(),
    stop() {
      alive = false;
      if (timer) clearTimeout(timer);
    },
  };
}

const attempt = Number(process.env.MEASURE_ATTEMPT ?? 1);
function store(result: Result, output: string) {
  mkdirSync(output, { recursive: true });
  const file = join(output, `${result.condition}-${result.attempt}.json`);
  writeFileSync(file, JSON.stringify(result, null, 2));
  return result;
}

async function measure(name: ConditionName, upstream: string, output: string) {
  const { fault, purchases, ticksPerSlot } = conditions[name];
  const direct = new Connection(upstream, 'confirmed');
  const genesisHash = await direct.getGenesisHash();
  const admin = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(process.env.ANCHOR_WALLET!, 'utf8')) as number[]),
  );
  const [proverSeed, quoteKey] = [randomBytes(32), randomBytes(32)];
  await prepare(direct, admin, proverSeed, quoteKey);
  // The buyer pays for the transfers of the load condition too, so the settler's fee payer stays separate.
  const [buyer, feePayer] = [Keypair.generate(), Keypair.generate()];
  await sendFresh(
    direct,
    new Transaction().add(
      SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: buyer.publicKey, lamports: 5e9 }),
      SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: feePayer.publicKey, lamports: 1e9 }),
    ),
    admin,
  );

  const proxy = startFaultRpc(upstream, fault);
  const { connection } = connectRpc({ url: proxy.url }, { timeoutMs: 2_000 });
  const chain = connectEcvrfChain({
    sources: [{ name: 'localnet', connection }],
    genesisHash,
    deployment: DEPLOYMENT,
    proverSeed,
    feePayer: {
      publicKey: feePayer.publicKey,
      async signTransaction(transaction) {
        transaction.partialSign(feePayer);
        return transaction;
      },
    },
    priorityFee: { unitLimit: 0, maxLamports: 0 },
  });
  const slots = sampleSlots(direct);
  const observed = new Map<string, Observed>();
  const observe = (ticket: string) => {
    const known = observed.get(ticket);
    if (known) return known;
    const fresh = { readable: null, built: null, firstSend: null, sends: 0, transactions: 0 };
    observed.set(ticket, fresh);
    return fresh;
  };
  let restart = () => {};
  let current = '';
  const watched: RelayerChain = {
    ...chain,
    async readPurchase(ticket) {
      const found = await chain.readPurchase(ticket);
      observe(ticket).readable ??= slots.now();
      return found;
    },
    async build(purpose, purchase, options) {
      const built = await chain.build(purpose, purchase, options);
      const seen = observe(purchase.ticket);
      if (built) seen.transactions++;
      if (built && purpose === 'settle') seen.built ??= slots.now();
      return built;
    },
    async send(attempt, options) {
      const seen = observe(current);
      seen.sends++;
      if (attempt.purpose === 'settle') seen.firstSend ??= slots.now();
      const sent = await chain.send(attempt, options);
      if (seen.sends === 1) restart();
      return sent;
    },
  };

  mkdirSync(output, { recursive: true });
  const database = join(output, `${name}.sqlite`);
  let host = startHost(database, watched);
  if (fault.kind === 'restart')
    restart = () => {
      host.stop();
      host = startHost(database, watched);
      void host.start();
    };
  await host.start();
  const stopLoad = fault.kind === 'load' ? startLoad(direct, buyer) : async () => {};

  const rows: Row[] = [];
  const save = (finished: boolean, stop: Pick<Result, 'stopped' | 'acceptedUnsaved'> = {}) =>
    store(
      { condition: name, attempt, ticksPerSlot, slotMs: slots.slotMs(), rows, finished, ...stop },
      output,
    );
  try {
    for (let i = 0; i < purchases; i++) {
      // Spread the purchases evenly over the three seconds between two passes.
      await sleep((INTERVAL_MS * i) / purchases);
      const requestId = randomBytes(16);
      const ticket = machineTicket(poolAddress, buyer.publicKey, requestId).toBase58();
      current = ticket;
      const quote = await encodeEcvrfQuote(direct, poolAddress, {
        buyer: buyer.publicKey,
        mint: nativeMint,
        amount: PRICE,
        expiresAt: Math.floor(Date.now() / 1_000) + 90,
        requestId,
      });
      const purchase = await requestEcvrfInstructions(direct, poolAddress, buyer.publicKey, requestId, {
        quote,
        signature: ed25519.sign(quote, quoteKey),
        quoteSigner: Keypair.fromSeed(quoteKey).publicKey,
      });
      proxy.arm();
      let accepted: number;
      try {
        accepted = await sendFresh(direct, new Transaction().add(...purchase), buyer);
      } catch (error) {
        // Every way out of `sendFresh` means that this purchase was not accepted. The ticket confirms it.
        const acceptedUnsaved = (await direct.getAccountInfo(new PublicKey(ticket), 'confirmed')) !== null;
        const text = error instanceof Error ? error.message : 'unknown';
        const reason = text.split('\n').find((part) => part.startsWith('Message: ')) ?? text;
        save(false, { stopped: `purchase ${i + 1} was not sent. ${reason.slice(0, 160)}`, acceptedUnsaved });
        throw error;
      }
      const until = Date.now() + PURCHASE_TIMEOUT_MS;
      // Saved now, so the purchase stays in the result if this process ends before its settlement.
      const measured = (landed: number | null, changes: Pick<Row, 'outcome' | 'claimed'>): Row => ({
        ticket,
        accepted,
        finalized: slots.whenFinalized(accepted),
        notYetFinalized: slots.beforeFinalized(accepted),
        elapsedMs: landed === null ? null : slots.elapsed(accepted, landed),
        ...observe(ticket),
        landed,
        ...changes,
      });
      rows.push(measured(null, { outcome: 'pending', claimed: false }));
      save(false);
      let job = await host.store.settlement.load(ticket);
      while (!job?.finished && Date.now() < until) {
        await sleep(200);
        if ((slots.now() ?? 0) >= accepted + 96) proxy.unblock();
        job = await host.store.settlement.load(ticket);
      }
      const landed = job?.outcome
        ? (await readEcvrfDraw(direct, { ticket: new PublicKey(ticket) })).data.updatedSlot
        : null;
      rows[i] = measured(landed, {
        outcome: job?.outcome ?? 'pending',
        claimed: job?.outcome === 'refunded' && job.finished,
      });
      save(false);
      console.log(JSON.stringify(rows.at(-1)));
      // The fixed pool accepts one purchase at a time, so an unresolved one ends the run.
      if (!job?.finished) break;
    }
    const pool = await readPool(direct);
    if (pool!.queue.length !== pool!.settled) console.error('A ticket is still pending in the pool');
  } finally {
    host.stop();
    await stopLoad();
    await slots.stop();
    await proxy.stop();
  }
  return save(true);
}

function publish(results: Result[], output: string, expected: ConditionName[] = []) {
  const { passed, markdown } = report(results, expected);
  writeFileSync(join(output, 'report.md'), markdown);
  if (process.env.GITHUB_STEP_SUMMARY)
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, markdown, { flag: 'a' });
  console.log(markdown);
  process.exitCode = passed ? 0 : 1;
}

const readResults = (directory: string) =>
  readdirSync(directory)
    .filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(readFileSync(join(directory, file), 'utf8')) as Result);

const [command, argument, output = '.demo/settlement-slots'] = Bun.argv.slice(2);
if (command === 'run' && argument in conditions) {
  const url = new URL(process.env.ANCHOR_PROVIDER_URL ?? '');
  if (url.hostname !== '127.0.0.1') throw new Error('Use the local validator RPC');
  publish([await measure(argument as ConditionName, url.origin, output)], output);
} else if (command === 'report') {
  // Earlier attempts come first, and the report goes into the last directory.
  const directories = Bun.argv.slice(3);
  publish(directories.flatMap(readResults), directories.at(-1)!, Object.keys(conditions) as ConditionName[]);
} else if (command === 'remaining') {
  console.log(JSON.stringify(remaining(Bun.argv.slice(3).flatMap(readResults))));
} else if (command === 'begin' && argument in conditions) {
  const condition = argument as ConditionName;
  const { ticksPerSlot } = conditions[condition];
  store({ condition, attempt, ticksPerSlot, slotMs: null, rows: [], finished: false }, output);
} else if (command === 'ticks' && argument in conditions) {
  console.log(conditions[argument as ConditionName].ticksPerSlot);
} else
  throw new Error(
    'Use begin or run <condition> [output], ticks <condition>, or remaining or report <directories>',
  );
