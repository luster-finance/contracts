import type { TransactionInstruction } from '@solana/web3.js';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  ComputeBudgetProgram,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  deserializeAssetV1,
  deserializeCollectionV1,
  MPL_CORE_PROGRAM_ID,
} from '@metaplex-foundation/mpl-core';
import { publicKey, lamports } from '@metaplex-foundation/umi';
import clusters from '../client/clusters.json' with { type: 'json' };
import {
  inventoryProgram,
  oracleNetwork,
  oraoProgram,
  poolAddress,
  collectionAddress,
  assetAddress,
  inventorySize,
  digest,
  appendInventoryHash,
  initializeInventory,
  seedInstruction,
  readPool,
} from '../client/inventory-draw.mjs';

const base = 'https://testnet.luster.finance/inventory';
const command = process.argv[2];
assert.ok(['metadata', 'seed', 'verify'].includes(command), 'Use metadata, seed or verify');
type AssetRecord = {
  serial: number;
  asset: string;
  name: string;
  uri: string;
  metadataSha256: string;
  image: string;
  imageSha256: string;
  mintSignature: string;
};
const rows: Omit<AssetRecord, 'mintSignature'>[] = [];
const rootAt = [Buffer.alloc(32)];
const media = new Map<string, Promise<string>>();
async function metadata(file: string) {
  const uri = base + '/' + file + '.json';
  const response = await fetch(uri);
  assert.ok(response.ok && response.headers.get('content-type')?.includes('application/json'), uri);
  const raw = Buffer.from(await response.arrayBuffer()),
    data: {
      name: string;
      schema: string;
      description: string;
      image: string;
      size?: number;
      properties: { files: { uri: string; type: string }[] };
      attributes: { trait_type: string; value: string | number }[];
    } = JSON.parse(raw.toString('utf8'));
  assert.equal(data.schema, 'luster.demo-coin');
  assert.match(data.description, /fictional/i);
  assert.ok(data.image.startsWith(base + '/images/'));
  assert.ok(data.properties.files.some((f) => f.uri === data.image && f.type === 'image/webp'));
  if (!media.has(data.image))
    media.set(
      data.image,
      (async () => {
        const response = await fetch(data.image);
        assert.ok(response.ok && response.headers.get('content-type')?.includes('image/webp'), data.image);
        const image = Buffer.from(await response.arrayBuffer());
        assert.equal(image.toString('ascii', 0, 4), 'RIFF');
        assert.equal(image.toString('ascii', 8, 12), 'WEBP');
        return digest(image).toString('hex');
      })(),
    );
  return {
    data,
    uri,
    metadataSha256: digest(raw).toString('hex'),
    imageSha256: await media.get(data.image)!,
  };
}
const collectionMeta = await metadata('collection');
assert.equal(collectionMeta.data.size, inventorySize);
assert.equal(collectionMeta.data.name, 'Luster Demo Edition');
for (let start = 1; start <= inventorySize; start += 10) {
  const batch = await Promise.all(
    Array.from({ length: 10 }, (_, i) => metadata(String(start + i).padStart(2, '0'))),
  );
  for (const item of batch) {
    const serial = rows.length + 1,
      { data, uri, metadataSha256, imageSha256 } = item;
    const traits = Object.fromEntries(data.attributes.map((a) => [a.trait_type, a.value]));
    assert.equal(traits.Serial, serial);
    assert.equal(traits.Edition, 'Demo');
    assert.equal(traits.Status, 'Fictional demo coin');
    for (const key of ['Issuer', 'Culture', 'Period', 'Denomination', 'Metal', 'Motif'])
      assert.ok(traits[key], key);
    assert.ok(data.name.endsWith('#' + String(serial).padStart(2, '0')));
    rows.push({
      serial,
      asset: assetAddress(serial).toBase58(),
      name: data.name,
      uri,
      metadataSha256,
      image: data.image,
      imageSha256,
    });
    rootAt.push(appendInventoryHash(rootAt[rootAt.length - 1], serial, Buffer.from(metadataSha256, 'hex')));
  }
}
assert.equal(new Set(rows.map((row) => row.name)).size, inventorySize);
const root = rootAt[rootAt.length - 1].toString('hex');
console.log('Verified', rows.length, 'metadata records and', media.size, 'images. Inventory hash:', root);
if (command === 'metadata') process.exit(0);

const c = new Connection(clusters.devnet.rpc, 'confirmed');
assert.equal(await c.getGenesisHash(), clusters.devnet.genesisHash);
assert.ok((await c.getAccountInfo(inventoryProgram))?.executable);
const manifestPath = 'client/inventory-devnet.json';
const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
if (manifest) {
  assert.equal(root, manifest.inventoryHash);
  assert.equal(collectionMeta.metadataSha256, manifest.collectionMetadataSha256);
  assert.equal(collectionMeta.imageSha256, manifest.collectionImageSha256);
  assert.equal(manifest.assets.length, inventorySize);
  for (const [i, row] of rows.entries()) {
    const { mintSignature, ...identity } = manifest.assets[i];
    assert.ok(mintSignature);
    assert.deepEqual(row, identity);
  }
}
mkdirSync('.demo', { recursive: true });
const journalPath = '.demo/inventory-mints.json';
const journal = existsSync(journalPath) ? JSON.parse(readFileSync(journalPath, 'utf8')) : {};
const save = () => {
  writeFileSync(journalPath + '.tmp', JSON.stringify(journal, null, 2));
  renameSync(journalPath + '.tmp', journalPath);
};
if (command === 'seed') {
  const admin = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(process.env.DEMO_PAYER!, 'utf8'))),
  );
  const send = (...ix: TransactionInstruction[]) =>
    sendAndConfirmTransaction(
      c,
      new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 900000 }), ...ix),
      [admin],
      { commitment: 'confirmed', preflightCommitment: 'confirmed' },
    );
  let pool = await readPool(c);
  if (!pool) {
    journal.initialize = await send(await initializeInventory(c, admin.publicKey));
    save();
    pool = await readPool(c);
  }
  assert.ok(pool, 'Initialized pool is unavailable');
  assert.equal(
    Buffer.from(pool.root).toString('hex'),
    rootAt[pool.seeded].toString('hex'),
    'Remote metadata differs from committed prefix',
  );
  for (let start = pool.seeded; start < rows.length; start += 5) {
    const batch = rows.slice(start, start + 5);
    const sig = await send(
      ...(await Promise.all(
        batch.map((row) =>
          seedInstruction(c, admin.publicKey, row.serial, row.name, Buffer.from(row.metadataSha256, 'hex')),
        ),
      )),
    );
    for (const row of batch) journal[row.serial] = sig;
    save();
    console.log('Seeded through', batch[batch.length - 1].serial, sig);
  }
}
const finalized = new Connection(clusters.devnet.rpc, 'finalized');
let pool;
for (let i = 0; i < 60; i++) {
  pool = await readPool(finalized);
  if (pool?.seeded === inventorySize) break;
  if (command === 'verify') break;
  await Bun.sleep(1000);
}
assert.equal(pool?.seeded, inventorySize);
assert.equal(Buffer.from(pool.root).toString('hex'), root);
const unpack = <T>(
  key: PublicKey | string,
  info: Awaited<ReturnType<Connection['getAccountInfo']>>,
  decode: (account: Parameters<typeof deserializeAssetV1>[0]) => T,
) => {
  assert.ok(info);
  assert.equal(info?.owner.toBase58(), MPL_CORE_PROGRAM_ID);
  return decode({
    publicKey: publicKey(key.toString()),
    owner: MPL_CORE_PROGRAM_ID,
    data: info.data,
    lamports: lamports(info.lamports),
    executable: false,
  });
};
const collection = unpack(
  collectionAddress,
  await finalized.getAccountInfo(collectionAddress),
  deserializeCollectionV1,
);
assert.equal(collection.updateAuthority, poolAddress.toString());
assert.equal(collection.numMinted, inventorySize);
assert.equal(collection.currentSize, inventorySize);
assert.equal(collection.name, collectionMeta.data.name);
assert.equal(collection.uri, collectionMeta.uri);
const snapshot = await finalized.getMultipleAccountsInfoAndContext(rows.map((r) => new PublicKey(r.asset)));
let held = 0;
for (const [i, row] of rows.entries()) {
  const asset = unpack(row.asset, snapshot.value[i], deserializeAssetV1);
  assert.equal(asset.name, row.name);
  assert.equal(asset.uri, row.uri);
  assert.equal(asset.updateAuthority.type, 'Collection');
  assert.equal(asset.updateAuthority.address, collectionAddress.toBase58());
  if (BigInt(pool.available.toString()) & (1n << BigInt(i)))
    assert.equal(asset.owner, poolAddress.toString());
  if (asset.owner === poolAddress.toString()) held++;
}
console.log(
  'Finalized slot',
  snapshot.context.slot,
  'collection size',
  collection.currentSize,
  'escrow owns',
  held,
  'queue',
  pool.queue.length,
);
if (command === 'seed' && !manifest) {
  assert.equal(pool.queue.length, 0, 'Seeding manifest must capture the before-draw snapshot');
  assert.equal(held, inventorySize);
  // Backfill an interrupted operator journal from the finalized creation transactions.
  const first = async (key: PublicKey) => {
    const history = await finalized.getSignaturesForAddress(key, { limit: 1000 });
    const sig = history.filter((x) => !x.err).at(-1)?.signature;
    assert.ok(sig, 'Creation transaction unavailable for ' + key);
    return sig;
  };
  const assets: AssetRecord[] = [];
  for (const row of rows)
    assets.push({ ...row, mintSignature: journal[row.serial] ?? (await first(new PublicKey(row.asset))) });
  const network = await finalized.getAccountInfoAndContext(oracleNetwork);
  assert.ok(network.value && network.value.owner.equals(oraoProgram));
  const networkData = network.value.data;
  const authorities = Array.from({ length: networkData.readUInt32LE(80) }, (_, i) =>
    new PublicKey(networkData.subarray(84 + i * 32, 116 + i * 32)).toString(),
  );
  const result = {
    oracleNetwork: {
      address: oracleNetwork.toString(),
      program: oraoProgram.toString(),
      slot: network.context.slot,
      requestFeeLamports: networkData.readBigUInt64LE(72).toString(),
      authorities,
    },
    cluster: 'devnet',
    genesisHash: clusters.devnet.genesisHash,
    program: inventoryProgram.toString(),
    pool: poolAddress.toString(),
    collection: collectionAddress.toString(),
    inventoryHash: root,
    collectionUri: collectionMeta.uri,
    collectionMetadataSha256: collectionMeta.metadataSha256,
    collectionImageSha256: collectionMeta.imageSha256,
    initialized: journal.initialize ?? (await first(collectionAddress)),
    beforeFirstDraw: {
      slot: snapshot.context.slot,
      commitment: 'finalized',
      seeded: inventorySize,
      escrowOwner: poolAddress.toString(),
      escrowCount: held,
      requests: pool.queue.length,
    },
    assets,
  };
  writeFileSync(manifestPath + '.tmp', JSON.stringify(result, null, 2) + '\n');
  renameSync(manifestPath + '.tmp', manifestPath);
}
