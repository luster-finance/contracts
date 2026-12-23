import { WorkerEntrypoint } from 'cloudflare:workers';
import { poolAddress } from '../client/gacha.mjs';
import type { ReserveInput, SettlerApi } from './api';

export { PoolSettler } from './pool';

const pool = poolAddress.toBase58();
const unavailable = { state: 'unavailable' } as const;

const settler = (env: Env) => env.POOL_SETTLER.getByName(pool);

/** Web's Service Binding `SETTLER`. The worker has no public URL. */
export class SettlerEntrypoint extends WorkerEntrypoint<Env> implements SettlerApi {
  async status(requested: string) {
    if (requested !== pool) return unavailable;
    try {
      return await settler(this.env).status(requested);
    } catch {
      console.log(JSON.stringify({ code: 'pool-unreachable' }));
      return unavailable;
    }
  }

  async reserve(input: ReserveInput) {
    if (input?.pool !== pool) return unavailable;
    try {
      const { requestId, expiresAt } = input;
      return await settler(this.env).reserve({ pool, requestId, expiresAt });
    } catch {
      console.log(JSON.stringify({ code: 'pool-unreachable' }));
      return unavailable;
    }
  }
}

export default {
  /** Starts a pool whose alarm or saved state was lost, and applies a new deployment without a purchase. */
  async scheduled(_controller, env) {
    try {
      await settler(env).kick();
    } catch {
      console.log(JSON.stringify({ code: 'pool-unreachable' }));
    }
  },
} satisfies ExportedHandler<Env>;
