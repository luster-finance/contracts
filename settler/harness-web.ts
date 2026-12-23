import type { ReserveInput, SettlerApi } from './api';

/** Stands in for web in worker.harness.ts. It calls the settler through the same Service Binding. */
export default {
  async fetch(request: Request, env: { SETTLER: SettlerApi }) {
    const [method, argument] = (await request.json()) as ['status', string] | ['reserve', ReserveInput];
    return Response.json(
      method === 'status' ? await env.SETTLER.status(argument) : await env.SETTLER.reserve(argument),
    );
  },
};
