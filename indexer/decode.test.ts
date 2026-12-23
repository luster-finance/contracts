import { BorshInstructionCoder, BorshCoder, BN, type IdlType, type Idl } from '@anchor-lang/core';
import { PublicKey } from '@solana/web3.js';
import { expect, test } from 'bun:test';
import bs58 from 'bs58';
import gacha from '../client/idl/gacha.json';
import marketplace from '../client/idl/marketplace.json';
import { decodeTransaction } from './decode';
import { decodeEvent } from './events';
import machineEvents from './fixtures/machine-events.json';

function trace(address: string, bytes: Buffer, accounts: string[] = []) {
  return {
    transaction: {
      signatures: ['signature'],
      message: {
        accountKeys: [address, ...accounts],
        instructions: [
          {
            programIdIndex: 0,
            accounts: accounts.map((_, i) => i + 1),
            data: bs58.encode(bytes),
          },
        ],
      },
    },
    meta: {
      err: null,
      innerInstructions: [],
      logMessages: [`Program ${address} invoke [1]`, `Program ${address} success`],
    },
  };
}

const missingEvents: Record<string, string> = {
  buyback: 'Missing machine event BuybackExecuted',
  claim_payment: 'Missing machine event PaymentClaimed',
  close_ecvrf_ticket: 'Missing ECVRF close event',
  configure_ecvrf: 'Missing machine event EcvrfConfigured',
  create_machine: 'Missing machine event PoolCreated',
  refund_ecvrf: 'Missing machine event DrawRefunded',
  register_prize: 'Missing machine event PrizeRegistered',
  remove_prize: 'Missing machine event PrizeRemoved',
  request_ecvrf: 'Incomplete ECVRF admission events',
  set_ticket_price: 'Missing machine event PriceChanged',
  settle_ecvrf: 'Missing machine event EcvrfDelivered',
  update_machine: 'Missing machine event PoolUpdated',
  withdraw_treasury: 'Missing machine event TreasuryWithdrawn',
};

test.each(gacha.instructions)('recognizes Gacha instruction $name', ({ name, discriminator, accounts }) => {
  const keys = accounts.map((a) => a.name);
  if (name === 'initialize') {
    expect(decodeTransaction(trace(gacha.address, Buffer.from(discriminator), keys))).toEqual([
      { kind: 'initialize', id: 'pool' },
    ]);
  } else if (name === 'seed') {
    const args = { serial: 1, name: 'Theron Owl', metadata_hash: Array(32).fill(0) };
    const bytes = new BorshInstructionCoder(gacha as unknown as Idl).encode('seed', args);
    expect(decodeTransaction(trace(gacha.address, bytes, keys))).toEqual([
      { kind: 'seed', pool: 'pool', asset: 'asset', serial: args.serial, name: args.name },
    ]);
  } else {
    expect(missingEvents[name]).toBeDefined();
    expect(() => decodeTransaction(trace(gacha.address, Buffer.from(discriminator)))).toThrow(
      new Error(missingEvents[name]),
    );
  }
});

test.each(marketplace.instructions)('recognizes Marketplace instruction $name', ({ discriminator }) => {
  expect(() => decodeTransaction(trace(marketplace.address, Buffer.from(discriminator)))).toThrow(
    new Error('Incomplete marketplace events'),
  );
});

function sample(type: IdlType): unknown {
  if (typeof type === 'object' && 'array' in type && typeof type.array[1] === 'number')
    return Array.from({ length: type.array[1] }, () => sample(type.array[0]));
  switch (type) {
    case 'bool':
      return false;
    case 'pubkey':
      return PublicKey.default;
    case 'u8':
    case 'u16':
    case 'u32':
      return 1;
    case 'u64':
    case 'u128':
      return new BN(1);
    default:
      throw Error('Unsupported Gacha event field type ' + JSON.stringify(type));
  }
}

const loggedEvents = gacha.events.filter(({ name }: { name: string }) => name !== 'EcvrfTicketClosed');
test.each(loggedEvents)('decodes the complete Gacha event $name', ({ name, discriminator }) => {
  const def = gacha.types.find((type) => type.name === name);
  if (!def || !('fields' in def.type) || !Array.isArray(def.type.fields))
    throw Error('Missing Gacha event type ' + name);
  const values = Object.fromEntries(def.type.fields.map(({ name, type }) => [name, sample(type as IdlType)]));
  const payload = new BorshCoder(gacha as unknown as Idl).types.encode(name, values);
  const bytes = Buffer.concat([Buffer.from(discriminator), payload]);
  expect(name).toBe(decodeEvent(bytes).kind);
  expect(() => decodeEvent(bytes.subarray(0, -1))).toThrow(new Error('Short event'));
});

test('DrawFulfilled carries the four pre-draw availability bitmaps', () => {
  const fixture = machineEvents.find((e) => e.name === 'DrawFulfilled')!;
  const event = decodeEvent(Buffer.from(fixture.base64, 'base64'));
  expect(event.kind === 'DrawFulfilled' && event.available_before).toEqual([
    '31',
    '7',
    (2n ** 70n + 1n).toString(),
    '0',
  ]);
});

test('an EcvrfDelivered event without the slot hash is rejected', () => {
  const event = gacha.events.find((e) => e.name === 'EcvrfDelivered')!;
  const beforeSlotHash = 3 * 32 + 2 + 80 + 64 + 32;
  const bytes = Buffer.concat([Buffer.from(event.discriminator), Buffer.alloc(beforeSlotHash)]);
  expect(() => decodeEvent(bytes)).toThrow(new Error('Short event'));
});
