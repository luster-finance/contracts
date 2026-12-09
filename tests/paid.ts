import type { TransactionInstruction } from '@solana/web3.js';
import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  PublicKey,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  SystemProgram,
  Transaction,
} from '@solana/web3.js';
import {
  ExtensionType,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMintInstruction,
  createInitializeTransferFeeConfigInstruction,
  createMintToInstruction,
  getAccount,
  getMintLen,
} from '@solana/spl-token';
import {
  nftIssuer,
  coreProgram,
  associatedTokenAddress,
  drawPaidInstructions,
  encodeQuote,
  initializePaidInstruction,
  nativeMint,
  paidDrawAddresses,
  readInventory,
  readPaidConfig,
  readPaidDraw,
  paidInventoryAddress,
  updatePaidConfigInstruction,
} from '../client/coin-nft.mjs';
import idl from '../client/idl/coin_draw.json' with { type: 'json' };

const rpc = process.env.ANCHOR_PROVIDER_URL;
assert.ok(rpc);
assert.equal(new URL(rpc).hostname, '127.0.0.1', 'Tests spend only isolated local funds');
const connection = new Connection(rpc, 'confirmed');
const admin = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(process.env.ANCHOR_WALLET!, 'utf8'))),
);
const code = Object.fromEntries(idl.errors.map((e) => [e.name, e.code]));

let sequence = 0;
async function execute(signers: Keypair[], ...instructions: TransactionInstruction[]) {
  const block = await connection.getLatestBlockhash();
  const tx = new Transaction({ feePayer: signers[0].publicKey, ...block }).add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 + ++sequence }),
    ...instructions,
  );
  tx.sign(...signers);
  const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  const result = await connection.confirmTransaction({ signature, ...block }, 'confirmed');
  return { signature, err: result.value.err };
}
const ok = async (...args: Parameters<typeof execute>) => {
  const tx = await execute(...args);
  assert.equal(tx.err, null, JSON.stringify(tx));
  return tx;
};
const customError = (tx: Awaited<ReturnType<typeof execute>>) => {
  const error = tx.err;
  if (typeof error !== 'object' || !error || !('InstructionError' in error)) return;
  const code = Array.isArray(error.InstructionError) ? error.InstructionError[1] : undefined;
  return code?.Custom;
};
const request = () => crypto.getRandomValues(new Uint8Array(16));
const now = () => Math.floor(Date.now() / 1000);

function signQuote(quote: Uint8Array, key: Keypair) {
  const der = Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    key.secretKey.subarray(0, 32),
  ]);
  return sign(null, quote, createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }));
}

const quoteKey = Keypair.generate();
const treasury = Keypair.generate();
const buyer = Keypair.generate();
const stranger = Keypair.generate();
await ok(
  [admin],
  ...[treasury, buyer, stranger].map((k) =>
    SystemProgram.transfer({
      fromPubkey: admin.publicKey,
      toPubkey: k.publicKey,
      lamports: 5 * LAMPORTS_PER_SOL,
    }),
  ),
);

// Only the upgrade authority can create the paid config; only its admin can change it.
const rejected = await execute(
  [stranger],
  await initializePaidInstruction(connection, stranger.publicKey, stranger.publicKey, stranger.publicKey),
);
assert.equal(customError(rejected), code.Unauthorized);
assert.equal(await readPaidConfig(connection), null);
await ok(
  [admin],
  await initializePaidInstruction(connection, admin.publicKey, stranger.publicKey, admin.publicKey),
);
const hijack = await execute(
  [stranger],
  await updatePaidConfigInstruction(connection, stranger.publicKey, stranger.publicKey, stranger.publicKey),
);
assert.equal(customError(hijack), code.Unauthorized);
await ok(
  [admin],
  await updatePaidConfigInstruction(connection, admin.publicKey, quoteKey.publicKey, treasury.publicKey),
);
const config = await readPaidConfig(connection);
assert.ok(
  config && config.quoteSigner.equals(quoteKey.publicKey) && config.treasury.equals(treasury.publicKey),
);
assert.deepEqual(await readInventory(connection, paidInventoryAddress), { remaining: 32, total: 32 });

// Test USDC (Token) and a Token-2022 mint that withholds a 1% transfer fee.
async function createMint(tokenProgram: PublicKey, feeBps: number) {
  const mint = Keypair.generate();
  const extensions = feeBps ? [ExtensionType.TransferFeeConfig] : [];
  const space = getMintLen(extensions);
  const instructions = [
    SystemProgram.createAccount({
      fromPubkey: admin.publicKey,
      newAccountPubkey: mint.publicKey,
      space,
      programId: tokenProgram,
      lamports: await connection.getMinimumBalanceForRentExemption(space),
    }),
  ];
  if (feeBps) {
    instructions.push(
      createInitializeTransferFeeConfigInstruction(
        mint.publicKey,
        admin.publicKey,
        admin.publicKey,
        feeBps,
        10n ** 12n,
        tokenProgram,
      ),
    );
  }
  instructions.push(createInitializeMintInstruction(mint.publicKey, 6, admin.publicKey, null, tokenProgram));
  for (const owner of [buyer.publicKey, treasury.publicKey, stranger.publicKey]) {
    instructions.push(
      createAssociatedTokenAccountIdempotentInstruction(
        admin.publicKey,
        associatedTokenAddress(owner, mint.publicKey, tokenProgram),
        owner,
        mint.publicKey,
        tokenProgram,
      ),
    );
  }
  instructions.push(
    createMintToInstruction(
      mint.publicKey,
      associatedTokenAddress(buyer.publicKey, mint.publicKey, tokenProgram),
      admin.publicKey,
      100_000_000n,
      [],
      tokenProgram,
    ),
  );
  await ok([admin, mint], ...instructions);
  return mint.publicKey;
}
const usdc = await createMint(TOKEN_PROGRAM_ID, 0);
const otherUsdc = await createMint(TOKEN_PROGRAM_ID, 0);
const feeToken = await createMint(TOKEN_2022_PROGRAM_ID, 100);
const tokenBalance = async (owner: PublicKey, mint: PublicKey, program = TOKEN_PROGRAM_ID) =>
  (await getAccount(connection, associatedTokenAddress(owner, mint, program), 'confirmed', program)).amount;

function quoteFor(overrides: Partial<Parameters<typeof encodeQuote>[0]> = {}) {
  return encodeQuote({
    buyer: buyer.publicKey,
    mint: usdc,
    amount: 2_500_000n,
    treasury: treasury.publicKey,
    expiresAt: now() + 600,
    requestId: request(),
    ...overrides,
  });
}
type DrawOptions = {
  signer?: Keypair;
  key?: Keypair;
  tokenProgram?: PublicKey;
  edit?: (ix: TransactionInstruction[]) => void;
};
async function paidDraw(
  quote: Uint8Array,
  { signer = buyer, key = quoteKey, tokenProgram = TOKEN_PROGRAM_ID, edit }: DrawOptions = {},
) {
  const instructions = [
    ...(await drawPaidInstructions(connection, {
      quote,
      signature: signQuote(quote, key),
      quoteSigner: key.publicKey,
      tokenProgram,
    })),
  ];
  edit?.(instructions);
  return execute([signer], ...instructions);
}
const account = (ix: TransactionInstruction, name: string) =>
  ix.keys[idl.instructions.find((i) => i.name === 'draw_paid')!.accounts.findIndex((a) => a.name === name)];
const field = (quote: Uint8Array, at: number, bytes: Uint8Array) => {
  const q = Buffer.from(quote);
  Buffer.from(bytes).copy(q, at);
  return q;
};
async function rejects(quote: Uint8Array, expected?: number, options?: DrawOptions) {
  const before = await tokenBalance(treasury.publicKey, usdc);
  const solBefore = await connection.getBalance(treasury.publicKey);
  const tx = await paidDraw(quote, options);
  assert.ok(tx.err, 'expected failure');
  if (expected !== undefined) assert.equal(customError(tx), expected, JSON.stringify(tx.err));
  assert.equal(await tokenBalance(treasury.publicKey, usdc), before);
  assert.equal(await connection.getBalance(treasury.publicKey), solBefore);
  const q = Buffer.from(quote);
  const holder = new PublicKey(q.subarray(40, 72));
  assert.equal(
    await connection.getAccountInfo(paidDrawAddresses(holder, q.subarray(152, 168)).receipt),
    null,
  );
  return tx;
}

// Missing signature: draw_paid alone, and a verification that is not the previous instruction.
await rejects(quoteFor(), code.MissingQuoteSignature, { edit: (ixs) => ixs.shift() });
await rejects(quoteFor(), code.MissingQuoteSignature, {
  edit: (ixs) => ixs.splice(1, 0, ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 })),
});
// Signed by a key other than the registered quote key.
await rejects(quoteFor(), code.WrongQuoteSigner, { key: stranger });
// Price lowered after signing: the verified message no longer matches the argument.
{
  const quote = quoteFor();
  const [verify, draw] = await drawPaidInstructions(connection, {
    quote,
    signature: signQuote(quote, quoteKey),
    quoteSigner: quoteKey.publicKey,
    tokenProgram: TOKEN_PROGRAM_ID,
  });
  const cheap = field(quote, 104, Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]));
  const [, cheapDraw] = await drawPaidInstructions(connection, {
    quote: cheap,
    signature: signQuote(cheap, quoteKey),
    quoteSigner: quoteKey.publicKey,
    tokenProgram: TOKEN_PROGRAM_ID,
  });
  const tx = await execute([buyer], verify, cheapDraw);
  assert.equal(customError(tx), code.QuoteMismatch);
  assert.ok(draw);
}
// Expired.
await rejects(quoteFor({ expiresAt: now() - 3600 }), code.QuoteExpired);
// Wrong buyer, wrong request ID and wrong program.
function retarget(draw: TransactionInstruction, owner: PublicKey, id: Uint8Array) {
  const { receipt, asset } = paidDrawAddresses(owner, id);
  account(draw, 'buyer').pubkey = owner;
  account(draw, 'receipt').pubkey = receipt;
  account(draw, 'asset').pubkey = asset;
  draw.data = Buffer.concat([draw.data.subarray(0, 8), Buffer.from(id), draw.data.subarray(24)]);
}
{
  const quote = quoteFor();
  await rejects(quote, code.WrongBuyer, {
    signer: stranger,
    edit: ([, draw]) => retarget(draw, stranger.publicKey, quote.subarray(152, 168)),
  });
  const other = request();
  await rejects(quote, code.WrongRequest, { edit: ([, draw]) => retarget(draw, buyer.publicKey, other) });
  assert.equal(await connection.getAccountInfo(paidDrawAddresses(buyer.publicKey, other).receipt), null);
}
await rejects(field(quoteFor(), 8, stranger.publicKey.toBytes()), code.WrongProgram);
// Insufficient funds: the buyer cannot cover the quoted amount.
await rejects(quoteFor({ amount: 100_000_001n }));
await rejects(quoteFor({ mint: nativeMint, amount: 50n * BigInt(LAMPORTS_PER_SOL) }));
// Zero price and a Token-2022 transfer fee that leaves the treasury short.
await rejects(quoteFor({ amount: 0n }), code.InsufficientPayment);
await rejects(quoteFor({ mint: feeToken }), code.InsufficientPayment, {
  tokenProgram: TOKEN_2022_PROGRAM_ID,
});
// Wrong destination: quote, treasury wallet or token account.
await rejects(quoteFor({ treasury: stranger.publicKey }), code.WrongTreasury);
await rejects(quoteFor(), code.WrongTreasury, {
  edit: ([, draw]) => {
    account(draw, 'treasury_token').pubkey = associatedTokenAddress(
      stranger.publicKey,
      usdc,
      TOKEN_PROGRAM_ID,
    );
  },
});
await rejects(quoteFor({ mint: nativeMint, amount: 1000n }), code.WrongTreasury, {
  edit: ([, draw]) => {
    account(draw, 'treasury').pubkey = stranger.publicKey;
  },
});
// Wrong mint: token accounts or mint differ from the quote, or SOL quote with token accounts.
await rejects(quoteFor(), code.WrongMint, {
  edit: ([, draw]) => {
    account(draw, 'payment_mint').pubkey = otherUsdc;
    account(draw, 'buyer_token').pubkey = associatedTokenAddress(
      buyer.publicKey,
      otherUsdc,
      TOKEN_PROGRAM_ID,
    );
    account(draw, 'treasury_token').pubkey = associatedTokenAddress(
      treasury.publicKey,
      otherUsdc,
      TOKEN_PROGRAM_ID,
    );
  },
});
await rejects(quoteFor(), code.WrongMint, {
  edit: ([, draw]) => {
    account(draw, 'buyer_token').pubkey = associatedTokenAddress(
      buyer.publicKey,
      otherUsdc,
      TOKEN_PROGRAM_ID,
    );
  },
});
await rejects(quoteFor({ mint: otherUsdc }), code.WrongMint, {
  edit: ([, draw]) => {
    account(draw, 'payment_mint').pubkey = usdc;
  },
});

// SPL payment: concurrent retries of one quote charge once and issue one coin.
const quote = quoteFor();
const requestId = new Uint8Array(quote.subarray(152, 168));
const buyerBefore = await tokenBalance(buyer.publicKey, usdc);
const race = await Promise.all([paidDraw(quote), paidDraw(quote)]);
assert.equal(race.filter((tx) => tx.err === null).length, 1, JSON.stringify(race));
assert.equal(await tokenBalance(treasury.publicKey, usdc), 2_500_000n);
assert.equal(await tokenBalance(buyer.publicKey, usdc), buyerBefore - 2_500_000n);
const coin = await readPaidDraw(connection, buyer.publicKey, requestId);
assert.ok(coin);
assert.equal(coin.owner, buyer.publicKey.toBase58());
assert.equal(coin.paymentMint, usdc.toBase58());
assert.equal(coin.amount, 2_500_000n);
assert.ok(coin.name.startsWith('Luster Demo Coin V2 Paid #'));
assert.equal(coin.metadata.attributes.find((a) => a.trait_type === 'Series')?.value, 'Demo V2 Paid');
// Reusing a spent quote fails and leaves balances unchanged.
const reuse = await paidDraw(quote);
assert.ok(reuse.err);
assert.equal(await tokenBalance(treasury.publicKey, usdc), 2_500_000n);
assert.deepEqual(await readPaidDraw(connection, buyer.publicKey, requestId), coin);

// SPL opt-in supplies the issuer after the token accounts.
const splQuote = quoteFor();
const splBefore = await tokenBalance(treasury.publicKey, usdc);
const splIssued = await ok(
  [buyer],
  ...(await drawPaidInstructions(connection, {
    issuance: 'nft-program',
    quote: splQuote,
    signature: signQuote(splQuote, quoteKey),
    quoteSigner: quoteKey.publicKey,
    tokenProgram: TOKEN_PROGRAM_ID,
  })),
);
assert.equal(await tokenBalance(treasury.publicKey, usdc), splBefore + 2_500_000n);

// SOL payment goes straight to the treasury wallet.
const solQuote = quoteFor({ mint: nativeMint, amount: 12_345_678n });
const solBefore = await connection.getBalance(treasury.publicKey);
const issued = await ok(
  [buyer],
  ...(await drawPaidInstructions(connection, {
    issuance: 'nft-program',
    quote: solQuote,
    signature: signQuote(solQuote, quoteKey),
    quoteSigner: quoteKey.publicKey,
  })),
);
assert.equal(await connection.getBalance(treasury.publicKey), solBefore + 12_345_678);
const solCoin = await readPaidDraw(connection, buyer.publicKey, solQuote.subarray(152, 168));
assert.ok(solCoin);
for (const { signature } of [splIssued, issued]) {
  const details = await connection.getTransaction(signature, { maxSupportedTransactionVersion: 0 });
  assert.ok(details?.meta?.logMessages?.includes(`Program ${nftIssuer} invoke [2]`));
  assert.ok(details?.meta?.logMessages?.includes(`Program ${coreProgram} invoke [3]`));
}
assert.equal(solCoin.paymentMint, nativeMint.toBase58());
assert.notEqual(solCoin.serial, coin.serial);
assert.deepEqual(await readInventory(connection, paidInventoryAddress), { remaining: 29, total: 32 });
console.log(
  'Paid draw verified quote checks, SPL replay protection, and treasury payments with SPL and SOL through the NFT issuer.',
);
