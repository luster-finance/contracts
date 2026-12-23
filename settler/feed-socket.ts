import { RpcFailure } from '../scripts/ecvrf-settler';
import type { FeedSocket } from './feed';
import type { RpcEndpoint } from './rpc-endpoint';

/**
 * Connect a WebSocket to an RPC. `fetch` can send the key in a header, which `new WebSocket` cannot, so the
 * key stays out of the URL. The error never contains the URL.
 */
export async function connectFeedSocket(
  { url, headers }: RpcEndpoint,
  { timeoutMs, onRequest }: { timeoutMs: number; onRequest: () => void },
): Promise<FeedSocket> {
  onRequest();
  // A signal that fires later could also end the open connection.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const response = await fetch(url, {
    headers: { ...headers, Upgrade: 'websocket' },
    redirect: 'error',
    signal: abort.signal,
  })
    .catch(() => null)
    .finally(() => clearTimeout(timer));
  const socket = response?.webSocket;
  if (!socket) {
    await response?.body?.cancel();
    throw new RpcFailure(response?.status === 429 ? 'rateLimit' : 'transport');
  }
  return {
    listen(on) {
      socket.addEventListener('message', ({ data }) => on.message(String(data)));
      socket.addEventListener('close', () => on.close());
      socket.addEventListener('error', () => on.close());
      socket.accept();
    },
    send: (message) => socket.send(message),
    close: () => socket.close(),
  };
}
