import { DurableObject } from 'cloudflare:workers';
import { gachaProgram, poolAddress } from '../client/gacha.mjs';
import { createEcvrfChecker } from '../scripts/ecvrf-check';
import { connectEcvrfChain, connectRpc } from '../scripts/ecvrf-relayer';
import { createEcvrfSettler, failureReason } from '../scripts/ecvrf-settler';
import type { ReserveInput, SettlerApi } from './api';
import { recordPublisher, stateKey, stateWriter } from './checks';
import { ConfigError, readConfig, readProverCheck, readProverSeed, type Settings } from './config';
import { createPoolFeed } from './feed';
import { connectFeedSocket } from './feed-socket';
import { createProverCheck } from './prover-check';
import { createPoolService, drillOf, utcDay } from './service';
import { createPoolStore } from './store';

const RPC_TIMEOUT_MS = 2_500;
/** A pass repeats this often while a setting is wrong, because a purchase may be waiting for the fix. */
const RETRY_MS = 60_000;

const limits = {
  maxSameFailures: 3,
  // At most two transactions each for settlement, refund and claim. The balance condition relies on it.
  maxRebuildsAfterLanding: 1,
  retryDelayMs: 10_000,
  haltedCheckMs: 600_000,
  unsupportedCheckMs: 3_600_000,
};

const unavailable = { state: 'unavailable' } as const;

/** Every log line of the worker. Callers pass fixed words and public values only. */
const log = (event: object) => console.log(JSON.stringify(event));

/** Settles one fixed pool. A single instance owns its reservations, tickets and stops. */
export class PoolSettler extends DurableObject<Env> implements SettlerApi {
  #store = createPoolStore(this.ctx.storage);
  #service: ReturnType<typeof createPoolService> | null = null;

  /** Built on first use. It throws only without a fee payer, a settling RPC or a genesis hash. */
  #start() {
    if (this.#service) return this.#service;
    const store = this.#store;
    const config = readConfig(this.env as unknown as Settings);
    for (const setting of config.issues) log({ code: 'invalid-setting', setting });
    const clock = { now: () => Date.now() };
    const sources = config.sources.map(({ name, ...endpoint }) => {
      const options = {
        timeoutMs: RPC_TIMEOUT_MS,
        onRequest: () => store.countRequest(name, utcDay(clock.now())),
      };
      return { name, endpoint, options, ...connectRpc(endpoint, options) };
    });
    const { genesisHash, deployment, proverSeed, feePayer, priorityFee, drill } = config;
    const chain = connectEcvrfChain({
      sources,
      genesisHash,
      deployment,
      proverSeed,
      feePayer: {
        publicKey: feePayer.publicKey,
        async signTransaction(transaction) {
          transaction.partialSign(feePayer);
          return transaction;
        },
      },
      priorityFee: {
        ...priorityFee,
        spend: (lamports) => store.spendPriorityFee(utcDay(clock.now()), lamports, priorityFee.dailyLamports),
      },
    });
    const settler = createEcvrfSettler({
      store: store.settlement,
      chain,
      clock,
      limits,
      report: log,
      drill: (purchase) => drillOf(store, drill, purchase),
      canSettle: config.issues.length === 0,
    });
    const publish = recordPublisher(this.env.ECVRF_CHECKS);
    const checker = createEcvrfChecker({
      genesisHash,
      store: { ...store.checks, publish },
      chain,
      clock,
      report: log,
    });
    const pool = poolAddress.toBase58();
    this.#service = createPoolService({
      pool,
      store,
      clock,
      alarm: {
        next: () => this.ctx.storage.getAlarm(),
        set: (at) => this.ctx.storage.setAlarm(at),
        clear: () => this.ctx.storage.deleteAlarm(),
      },
      settler,
      checkAll: checker.checkAll,
      chain,
      feed: createPoolFeed({
        pool,
        connect: () => connectFeedSocket(sources[0].endpoint, sources[0].options),
        clock,
        onChange: () => this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now())),
        onTraffic: sources[0].options.onRequest,
        logTraffic: {
          count: () => store.countLogTraffic(utcDay(clock.now())),
          today: () => store.logTraffic(utcDay(clock.now())),
        },
        later: (run, ms) => void setTimeout(run, ms),
        report: log,
      }),
      sources: sources.map(({ name }) => name),
      limited: sources[0].limited,
      writeState: stateWriter(this.env.ECVRF_CHECKS, stateKey(genesisHash, gachaProgram.toBase58(), pool)),
      config,
      report: log,
      background: (work) => this.ctx.waitUntil(work),
    });
    return this.#service;
  }

  /** Runs without the pool, the RPC or its public key, because it decides whether the key is registered. */
  #checkProver() {
    const env = this.env as unknown as Settings;
    const number = readProverCheck(env);
    if (number === null || this.#store.number(`proverCheck:${number}`)) return;
    const proof = createProverCheck(readProverSeed(env), number);
    log({ code: 'prover-check', ...proof });
    this.#store.setNumber(`proverCheck:${number}`, 1);
  }

  #reportFailure(error: unknown) {
    // An uncaught error would put its message, and any URL in it, into the log.
    if (error instanceof ConfigError) log({ code: 'invalid-setting', setting: error.setting });
    else log({ code: 'pass-failed', reason: failureReason(error) });
  }

  async status(pool: string) {
    try {
      return await this.#start().status(pool);
    } catch (error) {
      this.#reportFailure(error);
      return unavailable;
    }
  }

  async reserve(input: ReserveInput) {
    try {
      return await this.#start().reserve(input);
    } catch (error) {
      this.#reportFailure(error);
      return unavailable;
    }
  }

  async kick() {
    try {
      this.#checkProver();
    } catch (error) {
      this.#reportFailure(error);
    }
    try {
      await this.#start().kick();
    } catch (error) {
      this.#reportFailure(error);
    }
  }

  override async alarm() {
    try {
      await this.#start().wake();
    } catch (error) {
      this.#reportFailure(error);
      const next = await this.ctx.storage.getAlarm();
      if (next === null) await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
    }
  }
}
