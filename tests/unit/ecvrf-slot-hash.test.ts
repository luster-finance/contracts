import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { Connection, PublicKey, SYSVAR_SLOT_HASHES_PUBKEY } from '@solana/web3.js';
import { findEcvrfSlotHash, readEcvrfSlotHash } from '../../client/gacha.mjs';

const ACCEPTED = 1000;
const ROWS = 512;
const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const sysvar = new PublicKey('Sysvar1111111111111111111111111111111111111');

/** SlotHashes account data. Rows run from the newest slot to the oldest. */
function slotHashes(slots: number[], hashes: Record<number, string> = {}, count = slots.length) {
  const data = Buffer.alloc(8 + ROWS * 40);
  data.writeBigUInt64LE(BigInt(count));
  slots.slice(0, ROWS).forEach((slot, row) => {
    data.writeBigUInt64LE(BigInt(slot), 8 + row * 40);
    data.write(hashes[slot] ?? 'cc'.repeat(32), 16 + row * 40, 'hex');
  });
  return data;
}
const descending = (newest: number, count = ROWS) => Array.from({ length: count }, (_, i) => newest - i);

describe('findEcvrfSlotHash', () => {
  const find = (data: Buffer, slot = ACCEPTED) => findEcvrfSlotHash(data, String(slot));

  test('finds the row at either end and in the middle', () => {
    for (const newest of [ACCEPTED, ACCEPTED + 200, ACCEPTED + ROWS - 1])
      expect(find(slotHashes(descending(newest), { [ACCEPTED]: A }))).toEqual({
        status: 'found',
        slotHash: A,
      });
  });

  test('finds the row in a ledger with skipped slots', () => {
    const slots = [1090, 1031, ACCEPTED, 640];
    expect(find(slotHashes(slots, { [ACCEPTED]: A }))).toEqual({ status: 'found', slotHash: A });
  });

  test('separates a slot without a hash yet, an evicted row and a missing row', () => {
    expect(find(slotHashes(descending(ACCEPTED - 1))).status).toBe('pending');
    expect(find(slotHashes([])).status).toBe('pending');
    expect(find(slotHashes(descending(ACCEPTED + ROWS))).status).toBe('expired');
    // Fewer than 512 rows means that nothing was evicted.
    expect(find(slotHashes(descending(ACCEPTED + ROWS - 1, ROWS - 1))).status).toBe('missing');
    const skipped = descending(ACCEPTED + 200, ROWS + 1).filter((slot) => slot !== ACCEPTED);
    expect(find(slotHashes(skipped)).status).toBe('missing');
  });

  test('ignores bytes after the last row', () => {
    const data = slotHashes([ACCEPTED + 1, ACCEPTED], { [ACCEPTED]: A }, 1);
    expect(find(data).status).toBe('missing');
  });

  test('refuses data that is not a SlotHashes account', () => {
    const valid = slotHashes(descending(ACCEPTED + 1), { [ACCEPTED]: A });
    for (const data of [
      Buffer.alloc(0),
      valid.subarray(0, -1),
      Buffer.concat([valid, Buffer.alloc(1)]),
      slotHashes(descending(ACCEPTED + 1), {}, ROWS + 1),
      slotHashes([ACCEPTED, ACCEPTED + 1]),
      slotHashes([ACCEPTED, ACCEPTED]),
    ])
      expect(find(data).status).toBe('malformed');
  });
});

const outcomes = {
  A: () => slotHashes(descending(ACCEPTED + 200), { [ACCEPTED]: A }),
  B: () => slotHashes(descending(ACCEPTED + 200), { [ACCEPTED]: B }),
  missing: () => slotHashes(descending(ACCEPTED + 200, ROWS + 1).filter((slot) => slot !== ACCEPTED)),
  expired: () => slotHashes(descending(ACCEPTED + ROWS)),
  pending: () => slotHashes(descending(ACCEPTED - 1)),
  unreadable: () => Buffer.alloc(3),
};
type Outcome = keyof typeof outcomes;

function source(name: string, respond: () => Buffer | null, owner = sysvar, slot = 1300) {
  const connection = new Connection(`http://127.0.0.1:1/${name}`);
  const read = spyOn(connection, 'getAccountInfoAndContext').mockImplementation(async () => {
    const data = respond();
    return {
      context: { slot },
      value: data && { data, owner, executable: false, lamports: 1, rentEpoch: 0 },
    };
  });
  return { name, connection, read };
}

describe('readEcvrfSlotHash', () => {
  const both = (first: Outcome, second: Outcome, recorded?: string) =>
    readEcvrfSlotHash(
      [source('one', outcomes[first]), source('two', outcomes[second])],
      String(ACCEPTED),
      recorded,
    );

  // Every pair of outcomes, and the result when the delivery recorded A, B or nothing.
  const pairs: [Outcome, Outcome, { A: string; B: string; none: string }][] = [
    ['A', 'A', { A: 'found', B: 'mismatch', none: 'found' }],
    ['A', 'B', { A: 'conflict', B: 'conflict', none: 'conflict' }],
    ['A', 'missing', { A: 'conflict', B: 'conflict', none: 'conflict' }],
    ['A', 'expired', { A: 'unreadable', B: 'unreadable', none: 'unreadable' }],
    ['A', 'pending', { A: 'unreadable', B: 'unreadable', none: 'unreadable' }],
    ['A', 'unreadable', { A: 'unreadable', B: 'unreadable', none: 'unreadable' }],
    ['B', 'B', { A: 'mismatch', B: 'found', none: 'found' }],
    ['B', 'missing', { A: 'conflict', B: 'conflict', none: 'conflict' }],
    ['B', 'expired', { A: 'unreadable', B: 'unreadable', none: 'unreadable' }],
    ['B', 'pending', { A: 'unreadable', B: 'unreadable', none: 'unreadable' }],
    ['B', 'unreadable', { A: 'unreadable', B: 'unreadable', none: 'unreadable' }],
    ['missing', 'missing', { A: 'mismatch', B: 'mismatch', none: 'mismatch' }],
    ['missing', 'expired', { A: 'unreadable', B: 'unreadable', none: 'unreadable' }],
    ['missing', 'pending', { A: 'unreadable', B: 'unreadable', none: 'unreadable' }],
    ['missing', 'unreadable', { A: 'unreadable', B: 'unreadable', none: 'unreadable' }],
    ['expired', 'expired', { A: 'expired', B: 'expired', none: 'expired' }],
    ['expired', 'pending', { A: 'unreadable', B: 'unreadable', none: 'unreadable' }],
    ['expired', 'unreadable', { A: 'unreadable', B: 'unreadable', none: 'unreadable' }],
    ['pending', 'pending', { A: 'pending', B: 'pending', none: 'pending' }],
    ['pending', 'unreadable', { A: 'unreadable', B: 'unreadable', none: 'unreadable' }],
    ['unreadable', 'unreadable', { A: 'unreadable', B: 'unreadable', none: 'unreadable' }],
  ];

  test('the table covers every pair of outcomes', () => {
    const names = Object.keys(outcomes);
    const expected = names.flatMap((first, i) => names.slice(i).map((second) => `${first} ${second}`));
    expect(pairs.map(([first, second]) => `${first} ${second}`)).toEqual(expected);
  });

  test.each(pairs)('%s and %s in either order', async (first, second, expected) => {
    for (const [recorded, status] of [
      [A, expected.A],
      [B, expected.B],
      [undefined, expected.none],
    ] as const) {
      const result = await both(first, second, recorded);
      expect(result.status).toBe(status as typeof result.status);
      expect('slotHash' in result).toBe(status === 'found');
      if (result.status === 'found') expect(result.slotHash).toBe(first === 'A' ? A : B);
      const reversed = await both(second, first, recorded);
      const byOutcome = ({ sources, ...rest }: typeof result) => ({
        ...rest,
        sources: sources.map((read) => JSON.stringify({ ...read, name: '' })).sort(),
      });
      expect(byOutcome(reversed)).toEqual(byOutcome(result));
    }
  });

  test('a disagreement stays a conflict when a third source cannot be read', async () => {
    const sources = (['A', 'unreadable', 'B'] as const).map((name) => source(name, outcomes[name]));
    expect((await readEcvrfSlotHash(sources, String(ACCEPTED), A)).status).toBe('conflict');
    const agreed = [
      source('one', outcomes.A),
      source('two', outcomes.A),
      source('three', outcomes.unreadable),
    ];
    expect((await readEcvrfSlotHash(agreed, String(ACCEPTED), A)).status).toBe('unreadable');
  });

  test('reports what each source returned and reads each one once at finality', async () => {
    const sources = [source('one', outcomes.A, sysvar, 1201), source('two', outcomes.missing, sysvar, 1202)];
    expect(await readEcvrfSlotHash(sources, String(ACCEPTED))).toEqual({
      status: 'conflict',
      sources: [
        { name: 'one', contextSlot: 1201, status: 'found', slotHash: A },
        { name: 'two', contextSlot: 1202, status: 'missing' },
      ],
    });
    for (const { read } of sources) {
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(SYSVAR_SLOT_HASHES_PUBKEY, 'finalized');
    }
  });

  test('an absent account and an account with another owner are unreadable', async () => {
    const sources = [source('one', () => null), source('two', outcomes.A, PublicKey.default)];
    const format = { contextSlot: 1300, status: 'unreadable', reason: 'format' } as const;
    expect(await readEcvrfSlotHash(sources, String(ACCEPTED), A)).toEqual({
      status: 'unreadable',
      sources: [
        { name: 'one', ...format },
        { name: 'two', ...format },
      ],
    });
  });

  test('wrong arguments throw before any read', async () => {
    const one = source('one', outcomes.A);
    const two = source('two', outcomes.A);
    const twin = { name: 'twin', connection: one.connection };
    // The same endpoint in two spellings.
    const bare = { name: 'bare', connection: new Connection('http://127.0.0.1:1') };
    const slash = { name: 'slash', connection: new Connection('http://127.0.0.1:1/') };
    for (const sources of [[], [one], [one, { ...two, name: 'one' }], [one, twin], [bare, slash]])
      await expect(readEcvrfSlotHash(sources, String(ACCEPTED), A)).rejects.toThrow(
        'Compare at least two different RPC sources',
      );
    await expect(readEcvrfSlotHash([one, two], '01', A)).rejects.toThrow('unsigned integer');
    await expect(readEcvrfSlotHash([one, two], String(ACCEPTED), A.toUpperCase())).rejects.toThrow(
      'canonical hex',
    );
    expect(one.read).not.toHaveBeenCalled();
    expect(two.read).not.toHaveBeenCalled();
  });
});

describe('readEcvrfSlotHash over HTTP', () => {
  let requests = 0;
  const account = {
    data: [outcomes.A().toString('base64'), 'base64'],
    owner: sysvar.toBase58(),
    executable: false,
    lamports: 1,
    rentEpoch: 0,
    space: 20488,
  };
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      requests++;
      const { id } = (await request.json()) as { id: string };
      const reply = (body: object) => Response.json({ jsonrpc: '2.0', id, ...body });
      switch (new URL(request.url).pathname) {
        case '/limited':
          return new Response('Too many requests', { status: 429 });
        case '/limited-json':
          return reply({ error: { code: 429, message: 'Too many requests' } });
        case '/failing':
          return new Response('Bad gateway', { status: 502 });
        case '/shapeless':
          return reply({ result: { context: { slot: 1 }, value: 'not an account' } });
        default:
          return reply({ result: { context: { slot: 1300 }, value: account } });
      }
    },
  });
  afterAll(() => server.stop(true));
  const at = (name: string, port = server.port) => ({
    name,
    connection: new Connection(`http://127.0.0.1:${port}/${name}`, { disableRetryOnRateLimit: true }),
  });

  test('two working sources confirm the recorded value', async () => {
    const result = await readEcvrfSlotHash([at('one'), at('two')], String(ACCEPTED), A);
    expect(result).toMatchObject({ status: 'found', slotHash: A, sources: [{ contextSlot: 1300 }, {}] });
  });

  test.each([
    ['limited', 'rateLimit'],
    ['limited-json', 'rateLimit'],
    ['failing', 'transport'],
    ['shapeless', 'format'],
  ])('%s is reported as %s after one request', async (name, reason) => {
    requests = 0;
    const result = await readEcvrfSlotHash([at('one'), at(name)], String(ACCEPTED), A);
    expect(requests).toBe(2);
    expect(result.status).toBe('unreadable');
    expect(result.sources[1]).toEqual({
      name,
      contextSlot: null,
      status: 'unreadable',
      reason: reason as 'rateLimit',
    });
  });

  test('a refused connection is a transport failure', async () => {
    const result = await readEcvrfSlotHash([at('one'), at('closed', 1)], String(ACCEPTED), A);
    expect(result.sources[1]).toMatchObject({ status: 'unreadable', reason: 'transport' });
  });
});
