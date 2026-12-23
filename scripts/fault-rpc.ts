import { setTimeout as sleep } from 'node:timers/promises';
import type { Fault } from './settlement-slots';

/** A local JSON-RPC proxy that spoils the requests of one purchase at a time. */
export function startFaultRpc(upstream: string, fault: Fault) {
  let remaining = 0;
  let blocked = false;
  const seen = { requests: 0, sends: 0, dropped: 0, limited: 0 };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const send = (JSON.parse(body) as { method?: string }).method === 'sendTransaction';
      seen.requests++;
      if (send) seen.sends++;
      if (fault.kind === 'delay') await sleep(fault.ms);
      if (fault.kind === 'limited' && remaining > 0) {
        remaining--;
        seen.limited++;
        return new Response('', { status: 429 });
      }
      if (send && (blocked || (fault.kind === 'drop' && remaining > 0))) {
        remaining--;
        seen.dropped++;
        return new Response('', { status: 504 });
      }
      const response = await fetch(upstream, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      return new Response(await response.arrayBuffer(), {
        status: response.status,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  return {
    url: server.url.href,
    seen,
    /** Arm the faults of the next purchase. */
    arm() {
      remaining = fault.kind === 'drop' || fault.kind === 'limited' ? fault.count : 0;
      blocked = fault.kind === 'blocked';
    },
    unblock() {
      blocked = false;
    },
    stop: () => server.stop(true),
  };
}
