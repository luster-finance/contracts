/** Where a request goes and which headers it carries. The URL can appear in Cloudflare's fetch spans. */
export type RpcEndpoint = { url: string; headers: Record<string, string> };

/** A long word, or a shorter one that mixes letters and digits. */
const looksLikeKey = (segment: string) =>
  segment.length >= 16 || (segment.length >= 8 && /[a-z]/i.test(segment) && /[0-9]/.test(segment));

function assert(condition: unknown): asserts condition {
  if (!condition) throw new Error('Unsupported RPC URL');
}

/**
 * Parse one configured RPC URL. QuickNode puts its key into the path, which query redaction leaves in
 * logs and traces, so the key moves to the `x-token` header. Web's worker does the same. A key in the path
 * of any other provider is refused. The error never contains the URL.
 */
export function parseRpcEndpoint(value: string): RpcEndpoint {
  const url = URL.parse(value);
  assert(url && !url.username && !url.password && !url.hash);
  const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  assert(url.protocol === 'https:' || (url.protocol === 'http:' && local));
  if (url.hostname.replace(/\.$/, '').endsWith('.quiknode.pro')) {
    const token = /^\/([^/]*)\/?$/.exec(url.pathname)?.[1];
    assert(token !== undefined && !url.search);
    if (!token) return { url: url.href, headers: {} };
    let key: string;
    try {
      key = decodeURIComponent(token);
    } catch {
      throw new Error('Unsupported RPC URL');
    }
    assert(/^[\x21-\x7e]+$/.test(key));
    return { url: `${url.origin}/`, headers: { 'x-token': key } };
  }
  assert(!url.pathname.split('/').some(looksLikeKey));
  return { url: url.href, headers: {} };
}
