import { poolAddress } from '../client/gacha.mjs';
import { SILENCE_MS, subscriptions } from '../settler/feed';
import { parseRpcEndpoint, type RpcEndpoint } from '../settler/rpc-endpoint';
import { quickNodeUrl } from './settler-secrets';

/**
 * The pool can be quiet for hours. The clock changes in every slot, and the token program is named all the
 * time, so they show that messages of both kinds arrive.
 */
const busy = {
  accountSubscribe: 'SysvarC1ock11111111111111111111111111111111',
  logsSubscribe: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
};
/** The first IDs are the settler's own. */
const requests = [
  ...subscriptions(poolAddress.toBase58()),
  ...subscriptions(busy.accountSubscribe).slice(0, 1),
  ...subscriptions(busy.logsSubscribe).slice(2),
].map((request, i) => ({ ...request, id: i + 1 }));
const own = requests.slice(0, 3);
const notifications = ['slotNotification', 'accountNotification', 'logsNotification'];

/**
 * Open the settler's feed once, and print a yes or no for each part of it, with the number of messages.
 * Bun opens the connection here, and `fetch` does it in the worker, so only the URL, the header and the
 * messages are the same. An error counts as no and is not shown, because it can contain the URL.
 */
export async function verifyRpcFeed(
  { url, headers }: RpcEndpoint,
  print: (line: string) => void,
  { connectMs = 10_000, watchMs = 25_000, silenceMs = SILENCE_MS } = {},
) {
  const accepted = new Set<number>();
  const counts = new Map<string, number>();
  let slot = 0;
  let heardAt = 0;
  let longestPause = 0;
  // Bun's WebSocket takes headers, which the types of the browser do not know:
  // https://bun.com/docs/runtime/http/websockets
  const socket = new WebSocket(url.replace(/^http/, 'ws'), { headers } as unknown as string[]);
  const ended = Promise.withResolvers<void>();
  const opened = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), connectMs);
    socket.onopen = () => resolve(true);
    socket.onerror = socket.onclose = () => {
      clearTimeout(timer);
      resolve(false);
      ended.resolve();
    };
  });
  if (opened) {
    // The wait for the first slot counts too.
    heardAt = performance.now();
    socket.onmessage = ({ data }) => {
      try {
        const { id, result, method, params } = JSON.parse(String(data));
        if (typeof id === 'number' && typeof result === 'number') accepted.add(id);
        if (typeof method !== 'string') return;
        counts.set(method, (counts.get(method) ?? 0) + 1);
        // Like the worker, ignore a slot that repeats. A node that has stopped can still send it.
        if (method !== 'slotNotification' || !(params.result.slot > slot)) return;
        slot = params.result.slot;
        const now = performance.now();
        longestPause = Math.max(longestPause, now - heardAt);
        heardAt = now;
      } catch {
        // An unreadable message is missing in the counts.
      }
    };
    for (const request of requests) socket.send(JSON.stringify(request));
    const timer = Promise.withResolvers<void>();
    const watching = setTimeout(timer.resolve, watchMs);
    await Promise.race([timer.promise, ended.promise]);
    clearTimeout(watching);
  }
  const stayed = opened && socket.readyState === WebSocket.OPEN;
  longestPause = Math.max(longestPause, performance.now() - heardAt);
  socket.close();

  const results: [name: string, yes: boolean, count?: number][] = [
    ['connection', opened],
    ...own.map(({ id, method }): [string, boolean] => [method, accepted.has(id)]),
    ...notifications.map((name): [string, boolean, number] => {
      const count = counts.get(name) ?? 0;
      return [name, count > 0, count];
    }),
    [`a slot at least every ${SILENCE_MS / 1_000} seconds`, slot > 0 && longestPause <= silenceMs],
    ['connected until the end', stayed],
  ];
  for (const [name, yes, count] of results)
    print(`${name}: ${yes ? 'yes' : 'no'}${count === undefined ? '' : ` (${count})`}`);
  return results.every(([, yes]) => yes);
}

if (import.meta.main) {
  try {
    const endpoint = parseRpcEndpoint(quickNodeUrl(process.env));
    process.exitCode = (await verifyRpcFeed(endpoint, (line) => console.log(line))) ? 0 : 1;
  } catch (error) {
    // Only messages of `quickNodeUrl` and `parseRpcEndpoint` get here, and neither contains a value.
    console.error(error instanceof Error ? error.message : 'Failed');
    process.exitCode = 1;
  }
}
