import { BorshAccountsCoder, type Idl } from '@anchor-lang/core';
import { Connection, PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';

const endpoint = 'https://api.devnet.solana.com';
const commitment = 'finalized';
const historicalRevision = 'b8907b97675587d2180729f8c69209019826a218';
const referenceRevision = '7d407c0a5c714ccc518014698500bfd9c7cf0d73';

function inventoryIdl(revision: string): Idl {
  const git = Bun.spawnSync(['git', 'show', `${revision}:client/idl/inventory_draw.json`]);
  if (!git.success) throw new Error(git.stderr.toString());
  return JSON.parse(git.stdout.toString()) as Idl;
}

const historicalIdl = inventoryIdl(historicalRevision);
const referenceIdl = inventoryIdl(referenceRevision);
const historical = new BorshAccountsCoder(historicalIdl);
const reference = new BorshAccountsCoder(referenceIdl);
const program = new PublicKey(historicalIdl.address);
const orao = new PublicKey('VRFzZoJdhFWL8rkvu87LpKM3RbcVezpMEc6X5GVDr7y');
const connection = new Connection(endpoint, commitment);
const [genesis, minContextSlot] = await Promise.all([
  connection.getGenesisHash(),
  connection.getSlot(commitment),
]);
if (genesis !== 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG') {
  throw new Error(`Unexpected genesis ${genesis}`);
}

const scan = await connection.getProgramAccounts(program, {
  commitment,
  minContextSlot,
  withContext: true,
});
const byKey = new Map(scan.value.map((row) => [row.pubkey.toBase58(), row]));
const accountsByType = new Map<string, string[]>();
const unknown: string[] = [];
for (const { pubkey, account } of scan.value) {
  const definition = referenceIdl.accounts?.find(({ discriminator }) =>
    account.data.subarray(0, discriminator.length).equals(Buffer.from(discriminator)),
  );
  const address = pubkey.toBase58();
  if (!definition) {
    unknown.push(address);
    continue;
  }
  const keys = accountsByType.get(definition.name) ?? [];
  keys.push(address);
  accountsByType.set(definition.name, keys);
}

function decode(address: string, name: string) {
  const row = byKey.get(address);
  if (!row) throw new Error(`Missing ${name} ${address}`);
  const coder = name === 'MagicResult' ? reference : historical;
  return coder.decode(name, row.account.data);
}

const pools = (accountsByType.get('Pool') ?? []).map((address) => {
  const pool = decode(address, 'Pool');
  const queue = (pool.queue as PublicKey[]).map((key) => key.toBase58());
  return {
    address,
    seeded: pool.seeded,
    settled: pool.settled,
    queue,
    pending: queue.slice(pool.settled),
    availableMask: pool.available.toString(10),
    availableCount: Array.from(pool.available.toString(2)).filter((bit) => bit === '1').length,
  };
});
const machines = (accountsByType.get('Machine') ?? []).map((address) => {
  const machine = decode(address, 'Machine');
  return { address, pending: machine.pending?.toBase58() ?? null };
});
const tickets = (accountsByType.get('Ticket') ?? []).map((address) => {
  const ticket = decode(address, 'Ticket');
  const [magicAddress] = PublicKey.findProgramAddressSync(
    [Buffer.from('magic-result'), new PublicKey(address).toBuffer()],
    program,
  );
  const [oraoAddress] = PublicKey.findProgramAddressSync(
    [Buffer.from('orao-vrf-randomness-request'), Buffer.from(ticket.seed)],
    orao,
  );
  const randomness = ticket.randomness.toBase58();
  const provider = magicAddress.equals(ticket.randomness)
    ? 'magicblock'
    : oraoAddress.equals(ticket.randomness)
      ? 'orao'
      : 'unverified';
  return {
    address,
    provider,
    randomness,
    amount: ticket.amount.toString(10),
    state: Object.keys(ticket.state)[0],
    claimed: ticket.claimed,
    hasResultAccount: provider === 'magicblock' ? byKey.has(randomness) : undefined,
  };
});
const receipts = (accountsByType.get('Receipt') ?? []).map((address) => {
  const receipt = decode(address, 'Receipt');
  return {
    address,
    sequence: receipt.sequence,
    serial: receipt.serial,
    randomness: receipt.randomness.toBase58(),
    seed: bs58.encode(receipt.seed),
    amount: receipt.amount.toString(10),
    paymentMint: receipt.payment_mint.toBase58(),
    queued: pools.some(({ pending }) => pending.includes(address)),
  };
});
const oraoAddresses = [
  ...new Set([
    ...receipts.map(({ randomness }) => randomness),
    ...tickets.filter(({ provider }) => provider === 'orao').map(({ randomness }) => randomness),
  ]),
];
const oraoResults =
  oraoAddresses.length === 0
    ? []
    : await Promise.all(
        oraoAddresses.map(async (address) => {
          const result = await connection.getAccountInfoAndContext(new PublicKey(address), {
            commitment,
            minContextSlot: scan.context.slot,
          });
          const account = result.value;
          return {
            address,
            slot: result.context.slot,
            owner: account?.owner.toBase58() ?? null,
            discriminator: account?.data.subarray(0, 8).toString('hex') ?? null,
            variant: account?.owner.equals(orao) ? account.data[8] : undefined,
          };
        }),
      );

console.log(
  JSON.stringify(
    {
      observedAt: new Date().toISOString(),
      endpoint,
      commitment,
      genesis,
      program: program.toBase58(),
      historicalRevision,
      referenceRevision,
      minContextSlot,
      scanSlot: scan.context.slot,
      counts: Object.fromEntries([...accountsByType].map(([name, rows]) => [name, rows.length])),
      unknown,
      pools,
      machines,
      tickets,
      receipts,
      oraoResults,
    },
    null,
    2,
  ),
);
