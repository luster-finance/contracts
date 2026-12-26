import assert from 'node:assert/strict';
import { resolve, sep } from 'node:path';
import { readFileSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import { Connection, PublicKey } from '@solana/web3.js';
import {
  deserializeAssetV1,
  deserializeCollectionV1,
  MPL_CORE_PROGRAM_ID,
} from '@metaplex-foundation/mpl-core';
import { publicKey, lamports } from '@metaplex-foundation/umi';
import clusters from '../client/clusters.json' with { type: 'json' };
import { devnetApproval } from './deploy-gacha.ts';
import { devnetPayer } from './devnet-payer.ts';
import { checkInventory, createPool, openMintJournal, seedCoins } from './gacha-pool.ts';
import {
  gachaProgram,
  poolAddress,
  collectionAddress,
  assetAddress,
  inventorySize,
  digest,
  appendInventoryHash,
  readPool,
} from '../client/gacha.mjs';

const base = 'https://testnet.luster.finance/inventory';
const edition = 'Luster Coin Pack';
const [command, argument, approvedInventory = '', ...extra] = Bun.argv.slice(2);
const directory = command === 'metadata' ? argument : undefined;
assert.ok(
  ['metadata', 'initialize', 'seed', 'verify'].includes(command),
  'Use metadata [directory], verify, or initialize or seed with <approved SHA-256> <approved inventory hash>',
);
const spends = command === 'initialize' || command === 'seed';
assert.ok(spends || command === 'metadata' || !argument, 'This command takes no other argument');
assert.ok(!extra.length && (spends || !approvedInventory), 'Too many arguments');
// Refuse a missing hash before anything is read.
const approval = spends ? devnetApproval(argument) : null;
if (spends) assert.match(approvedInventory, /^[0-9a-f]{64}$/, 'Pass the approved inventory hash');
const manifestPath = 'client/inventory-devnet.json';
const manifest =
  command !== 'metadata' && existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
// The addresses of the coins depend on the program ID, so the record of another program can never match.
if (manifest)
  assert.equal(
    manifest.program,
    gachaProgram.toBase58(),
    `${manifestPath} records the coins of another program ID. Rename that record first. Nothing was sent`,
  );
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
async function readMetadataBytes(uri: string, contentType: string) {
  if (directory) {
    const root = resolve(directory);
    const path = resolve(root, uri.slice(base.length + 1));
    assert.ok(path.startsWith(root + sep), uri);
    return Buffer.from(await Bun.file(path).arrayBuffer());
  }
  const response = await fetch(uri);
  assert.ok(response.ok && response.headers.get('content-type')?.includes(contentType), uri);
  return Buffer.from(await response.arrayBuffer());
}

async function metadata(file: string) {
  const uri = base + '/' + file + '.json';
  const raw = await readMetadataBytes(uri, 'application/json'),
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
        const image = await readMetadataBytes(data.image, 'image/webp');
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
assert.equal(collectionMeta.data.name, edition);
for (let start = 1; start <= inventorySize; start += 10) {
  const batch = await Promise.all(
    Array.from({ length: 10 }, (_, i) => metadata(String(start + i).padStart(2, '0'))),
  );
  for (const item of batch) {
    const serial = rows.length + 1,
      { data, uri, metadataSha256, imageSha256 } = item;
    const traits = Object.fromEntries(data.attributes.map((a) => [a.trait_type, a.value]));
    assert.ok(!Object.hasOwn(traits, 'Serial'), uri + ' has a Serial attribute');
    assert.equal(traits.Edition, edition);
    assert.equal(traits.Status, 'Fictional demo coin');
    for (const key of ['Issuer', 'Culture', 'Period', 'Denomination', 'Metal', 'Motif'])
      assert.ok(traits[key], key);
    assert.doesNotMatch(data.name.trimEnd(), /\p{Nd}$/u, uri + ' ends with a number');
    assert.ok(
      Buffer.byteLength(data.name) > 0 && Buffer.byteLength(data.name) <= 64,
      uri + ' has an invalid name length',
    );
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
const plan = {
  collection: { name: collectionMeta.data.name, uri: collectionMeta.uri },
  coins: rows,
  inventoryHash: spends ? approvedInventory : root,
};
checkInventory(plan);

const c = new Connection(clusters.devnet.rpc, 'confirmed');
assert.equal(await c.getGenesisHash(), clusters.devnet.genesisHash);
assert.ok((await c.getAccountInfo(gachaProgram))?.executable);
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
const record = approval ? openMintJournal('.demo', clusters.devnet.genesisHash, gachaProgram) : null;
const finalized = new Connection(clusters.devnet.rpc, 'finalized');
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
async function checkCollection(minted: number) {
  const collection = unpack(
    collectionAddress,
    await finalized.getAccountInfo(collectionAddress),
    deserializeCollectionV1,
  );
  assert.equal(collection.updateAuthority, poolAddress.toString());
  assert.equal(collection.numMinted, minted);
  assert.equal(collection.currentSize, minted);
  assert.equal(collection.name, collectionMeta.data.name);
  assert.equal(collection.uri, collectionMeta.uri);
  return collection;
}
if (approval && record) {
  const { signatures: journal, save } = record;
  const admin = devnetPayer();
  if (command === 'initialize') {
    const signature = await createPool(approval, admin, plan);
    if (signature) {
      journal.initialize = signature;
      save();
      console.log('Created the pool', signature);
    } else console.log('The pool already exists. Recorded creation:', journal.initialize ?? 'none');
  }
  const pool = await readPool(c);
  assert.ok(pool, 'The pool does not exist. Run initialize first');
  assert.equal(
    Buffer.from(pool.root).toString('hex'),
    rootAt[pool.seeded].toString('hex'),
    'Remote metadata differs from committed prefix',
  );
  if (command === 'initialize') {
    for (let i = 0; i < 60 && !(await readPool(finalized)); i++) await Bun.sleep(1000);
    const { name } = await checkCollection(pool.seeded);
    console.log('Finalized pool', poolAddress.toString(), 'collection', collectionAddress.toString(), name);
    process.exit(0);
  }
  await seedCoins(approval, admin, plan, (serials, signature) => {
    for (const serial of serials) journal[serial] = signature;
    save();
    console.log('Seeded through', serials[serials.length - 1], signature);
  });
}
let pool;
for (let i = 0; i < 60; i++) {
  pool = await readPool(finalized);
  if (pool?.seeded === inventorySize) break;
  if (command === 'verify') break;
  await Bun.sleep(1000);
}
assert.equal(pool?.seeded, inventorySize);
assert.equal(Buffer.from(pool.root).toString('hex'), root);
const collection = await checkCollection(inventorySize);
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
if (record && command === 'seed' && !manifest) {
  const { signatures: journal } = record;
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
  const result = {
    cluster: 'devnet',
    genesisHash: clusters.devnet.genesisHash,
    program: gachaProgram.toString(),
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
