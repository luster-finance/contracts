import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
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
  encodeTimedRequestId,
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
import { averageUsage, coreList, readCoreTimes } from './core-usage';
import { startFaultRpc } from './fault-rpc';
import { NotAccepted, sendFresh } from './send-fresh';
import {
  type Archive,
  type ConditionName,
  type Result,
  type Row,
  conditions,
  fromArchive,
  remaining,
  report,
} from './settlement-slots';
import { averageSlotMs, type Sample, warmUp } from './warm-up';

const INTERVAL_MS = 3_000;
const PRICE = 120_000;
const DEPLOYMENT = 'a1'.repeat(32);
/** Describes the untouched files of an earlier run in the same directory. */
const ARCHIVE = 'archive.json';
const PURCHASE_TIMEOUT_MS = 180_000;

type Observed = Pick<Row, 'readable' | 'built' | 'firstSend' | 'sends' | 'transactions'>;

/** Sample both slots faster than they change, independently of the settler's connection. */
function sampleSlots(connection: Connection) {
  const started = performance.now();
  const samples: Sample[] = [];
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
    samples: samples as readonly Sample[],
    /** The clock of the samples. */
    time: () => performance.now() - started,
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
    async stop() {
      running = false;
      await done;
    },
  };
}

/** All cores of the machine, also when this process may use only some. */
const coreCount = () => readCoreTimes()?.length ?? cpus().length;
/** One spinning process for every two cores, as in the first run. */
const burnerCount = () => Math.ceil(coreCount() / 2);

/** Transfers in every block and the spinning processes. All of them run on the cores of this process. */
function startLoad(connection: Connection, payer: Keypair) {
  const burners: ChildProcess[] = Array.from({ length: burnerCount() }, () =>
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
      deferredClaimMs: 5_400_000,
      unsupportedCheckMs: 3_600_000,
    },
    report: (event) => console.error(JSON.stringify(event)),
  });
  const watch = createEcvrfWatch({
    clock,
    intervalMs: () => INTERVAL_MS,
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
  const { fault, purchases, ticksPerSlot, warmUpMs } = conditions[name];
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
      if ('purpose' in attempt && attempt.purpose === 'settle') seen.firstSend ??= slots.now();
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
  const counted = await warmUp({
    ms: warmUpMs,
    startLoad: () => (fault.kind === 'load' ? startLoad(direct, buyer) : async () => {}),
    wait: sleep,
    now: slots.time,
    samples: slots.samples,
    readCores: readCoreTimes,
  });
  const cores = (): Result['cores'] => ({
    total: coreCount(),
    validator: coreList(process.env.VALIDATOR_CORES),
    settler: coreList(process.env.SETTLER_CORES),
    spinning: fault.kind === 'load' ? burnerCount() : 0,
    usage: averageUsage(counted.coresBefore, readCoreTimes()),
  });
  const rows: Row[] = [];
  let completed: Result;
  const save = (finished: boolean, stop: Pick<Result, 'stopped' | 'unsavedPurchase'> = {}) =>
    store(
      {
        condition: name,
        attempt,
        ticksPerSlot,
        slotMs: averageSlotMs(slots.samples, counted.from),
        warmUp: counted.warmUp,
        rows,
        finished,
        cores: cores(),
        ...stop,
      },
      output,
    );
  try {
    for (let i = 0; i < purchases; i++) {
      // Spread the purchases evenly over the three seconds between two passes.
      await sleep((INTERVAL_MS * i) / purchases);
      const expiresAt = Math.floor(Date.now() / 1_000) + 90;
      const requestId = encodeTimedRequestId(expiresAt, randomBytes(8));
      const ticket = machineTicket(poolAddress, buyer.publicKey, requestId).toBase58();
      current = ticket;
      const quote = await encodeEcvrfQuote(direct, poolAddress, {
        buyer: buyer.publicKey,
        mint: nativeMint,
        amount: PRICE,
        expiresAt,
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
        const unsavedPurchase = error instanceof NotAccepted ? 'not accepted' : 'unknown';
        const reason = error instanceof Error ? error.message : 'unknown error';
        save(false, {
          stopped: `purchase ${i + 1} ${unsavedPurchase}. ${reason.slice(0, 160)}`,
          unsavedPurchase,
        });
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
    // Saved before the load ends, so that the usage covers only the measurement.
    completed = save(true);
  } finally {
    host.stop();
    await counted.stopLoad();
    await slots.stop();
    await proxy.stop();
  }
  return completed;
}

function publish(results: Result[], output: string, complete = false) {
  const { passed, markdown } = report(results, complete);
  writeFileSync(join(output, 'report.md'), markdown);
  if (process.env.GITHUB_STEP_SUMMARY)
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, markdown, { flag: 'a' });
  console.log(markdown);
  process.exitCode = passed ? 0 : 1;
}

function readResults(directory: string): Result[] {
  const files = readdirSync(directory)
    .filter((name) => name.endsWith('.json') && name !== ARCHIVE)
    .map((name) => ({ name, content: readFileSync(join(directory, name), 'utf8') }));
  const archive = join(directory, ARCHIVE);
  return existsSync(archive)
    ? fromArchive(JSON.parse(readFileSync(archive, 'utf8')) as Archive, files)
    : files.map(({ content }) => JSON.parse(content) as Result);
}

const [command, argument, output = '.demo/settlement-slots'] = Bun.argv.slice(2);
if (command === 'run' && argument in conditions) {
  const url = new URL(process.env.ANCHOR_PROVIDER_URL ?? '');
  if (url.hostname !== '127.0.0.1') throw new Error('Use the local validator RPC');
  publish([await measure(argument as ConditionName, url.origin, output)], output);
} else if (command === 'report') {
  // Earlier attempts come first, and the report goes into the last directory.
  const directories = Bun.argv.slice(3);
  publish(directories.flatMap(readResults), directories.at(-1)!, true);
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
