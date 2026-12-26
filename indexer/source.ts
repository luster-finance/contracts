import { z } from 'zod';
import { maxTransactionVersion } from '../client/gacha.mjs';
import type { Store, Block } from './store';
import type { Head } from './model';

const slotSchema = z.number().int().nonnegative().safe();
const header = z.object({ blockhash: z.string(), parentSlot: slotSchema, previousBlockhash: z.string() });
const rawBlock = header.extend({ blockTime: slotSchema.nullable(), transactions: z.array(z.unknown()) });
const sig = z.object({ transaction: z.object({ signatures: z.array(z.string()).min(1) }) });
type Commitment = 'confirmed' | 'finalized';

export class Rpc {
  constructor(private readonly url: string) {}
  async call<S extends z.ZodType>(method: string, params: unknown[], schema: S): Promise<z.output<S>> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!res.ok) throw Error(method + ' HTTP ' + res.status);
    const data = z
      .object({ result: z.unknown(), error: z.object({ code: z.number() }).optional() })
      .parse(await res.json());
    if (data.error) throw Error(method + ' RPC ' + data.error.code);
    return schema.parse(data.result);
  }
  genesis() {
    return this.call('getGenesisHash', [], z.string().min(1));
  }
  tip(commitment: Commitment) {
    return this.call('getSlot', [{ commitment }], slotSchema);
  }
  slots(from: number, to: number, commitment: Commitment) {
    return this.call('getBlocks', [from, to, { commitment }], z.array(slotSchema));
  }
  next(from: number, commitment: Commitment) {
    return this.call('getBlocksWithLimit', [from, 1, { commitment }], z.array(slotSchema));
  }
  async hash(slot: number, commitment: Commitment): Promise<Head> {
    const data = await this.call(
      'getBlock',
      [slot, { commitment, transactionDetails: 'none', rewards: false }],
      header,
    );
    return { slot, hash: data.blockhash };
  }
  async block(slot: number, commitment: Commitment): Promise<Block> {
    const data = await this.call(
      'getBlock',
      [
        slot,
        {
          commitment,
          encoding: 'json',
          transactionDetails: 'full',
          rewards: false,
          maxSupportedTransactionVersion: maxTransactionVersion,
        },
      ],
      rawBlock,
    );
    const transactions = data.transactions.map((raw) => ({
      signature: sig.parse(raw).transaction.signatures[0],
      raw,
    }));
    return {
      slot,
      blockTime: data.blockTime,
      hash: data.blockhash,
      parent: { slot: data.parentSlot, hash: data.previousBlockhash },
      transactions,
    };
  }
}

export class Source {
  lastSuccess = 0;
  tip = 0;
  private lastAdvance = 0;
  constructor(
    readonly db: Store,
    readonly rpc: Rpc,
  ) {}
  ready() {
    const head = this.db.head();
    return (
      !!head &&
      this.tip - head.slot <= 8 &&
      Date.now() - this.lastSuccess < 10000 &&
      Date.now() - this.lastAdvance < 15000
    );
  }
  private async reconcile() {
    const final = this.db.head(true);
    const rows = this.db.db.query<Head, []>('SELECT slot,hash FROM blocks ORDER BY slot DESC').all();
    for (const row of rows) {
      if (
        (await this.rpc.slots(row.slot, row.slot, 'confirmed')).length &&
        (await this.rpc.hash(row.slot, 'confirmed')).hash === row.hash
      ) {
        if (row.slot !== rows[0].slot) this.db.rollback(row.slot);
        return;
      }
      if (final?.slot === row.slot) throw Error('Finalized history conflict');
    }
    this.db.rollback(this.db.start - 1);
  }
  async step() {
    const [tip, root] = await Promise.all([this.rpc.tip('confirmed'), this.rpc.tip('finalized')]);
    if (tip > this.tip) this.lastAdvance = Date.now();
    this.tip = tip;
    const head = this.db.head();
    if (head && tip < head.slot) throw Error('RPC behind local cursor');
    const from = (head?.slot ?? this.db.start - 1) + 1;
    const commitment = from <= root ? 'finalized' : 'confirmed';
    const to = Math.min(from + 31, commitment === 'finalized' ? root : tip);
    let slots = from <= to ? await this.rpc.slots(from, to, commitment) : [];
    if (!slots.length && to < tip && from <= to) {
      const [next] = await this.rpc.next(from, 'confirmed');
      if (next !== undefined && next <= tip) slots = [next];
    }
    for (let i = 0; i < slots.length; i += 4) {
      const batch = await Promise.all(
        slots.slice(i, i + 4).map((slot) => this.rpc.block(slot, slot <= root ? 'finalized' : 'confirmed')),
      );
      for (const block of batch) {
        const current = this.db.head();
        if (current && (current.slot !== block.parent.slot || current.hash !== block.parent.hash)) {
          await this.reconcile();
          throw Error('Ancestry changed or RPC history has a gap');
        }
        this.db.apply(block);
        if (block.slot <= root) this.db.finalize(block);
      }
    }
    if (!slots.length && head && head.slot > (this.db.head(true)?.slot ?? this.db.start - 1))
      await this.reconcile();
    const candidate = this.db.db
      .query<Head, [number]>(
        'SELECT slot,hash FROM blocks WHERE finalized=0 AND slot<=? ORDER BY slot DESC LIMIT 1',
      )
      .get(root);
    if (candidate) {
      if (
        !(await this.rpc.slots(candidate.slot, candidate.slot, 'finalized')).length ||
        (await this.rpc.hash(candidate.slot, 'finalized')).hash !== candidate.hash
      ) {
        await this.reconcile();
        throw Error('Root changed before promotion');
      }
      this.db.finalize(candidate);
    }
    this.lastSuccess = Date.now();
    return to < tip && slots.length > 0;
  }
  async follow(signal: AbortSignal) {
    let delay = 250;
    while (!signal.aborted) {
      try {
        const backfill = await this.step();
        delay = 250;
        if (!backfill) await Bun.sleep(delay);
      } catch (error) {
        this.lastSuccess = 0;
        console.error(
          JSON.stringify({
            component: 'indexer',
            slot: this.db.head()?.slot,
            error: error instanceof Error ? error.message : 'RPC failure',
          }),
        );
        await Bun.sleep(delay);
        delay = Math.min(10000, delay * 2);
      }
    }
  }
}
