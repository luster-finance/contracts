import assert from 'node:assert/strict';
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMintInstruction,
  createInitializeTransferFeeConfigInstruction,
  createMintToInstruction,
  ExtensionType,
  getAccount,
  getMintLen,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import payments from '../client/idl/payments.json';
import { associatedTokenAddress } from '../client/payments.mjs';
import {
  encodeInventoryQuote,
  oracleAddress,
  readPool,
  readReceipt,
  receiptAddress,
  requestInstructions,
} from '../client/inventory-draw.mjs';

export async function testTokenReservations(
  c: Connection,
  admin: Keypair,
  buyer: Keypair,
  treasury: PublicKey,
  signQuote: (quote: Uint8Array) => Uint8Array,
) {
  assert.equal(new URL(c.rpcEndpoint).hostname, '127.0.0.1');
  const amount = 2_500_000n;
  for (const tokenProgram of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const feeMint = tokenProgram.equals(TOKEN_2022_PROGRAM_ID);
    const mint = Keypair.generate();
    const space = getMintLen(feeMint ? [ExtensionType.TransferFeeConfig] : []);
    const source = associatedTokenAddress(buyer.publicKey, mint.publicKey, tokenProgram);
    const destination = associatedTokenAddress(treasury, mint.publicKey, tokenProgram);
    const setup = new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: admin.publicKey,
        newAccountPubkey: mint.publicKey,
        programId: tokenProgram,
        space,
        lamports: await c.getMinimumBalanceForRentExemption(space),
      }),
    );
    if (feeMint)
      setup.add(
        createInitializeTransferFeeConfigInstruction(
          mint.publicKey,
          admin.publicKey,
          admin.publicKey,
          100,
          amount,
          tokenProgram,
        ),
      );
    setup.add(
      createInitializeMintInstruction(mint.publicKey, 6, admin.publicKey, null, tokenProgram),
      createAssociatedTokenAccountIdempotentInstruction(
        admin.publicKey,
        source,
        buyer.publicKey,
        mint.publicKey,
        tokenProgram,
      ),
      createAssociatedTokenAccountIdempotentInstruction(
        admin.publicKey,
        destination,
        treasury,
        mint.publicKey,
        tokenProgram,
      ),
      createMintToInstruction(mint.publicKey, source, admin.publicKey, amount, [], tokenProgram),
    );
    await sendAndConfirmTransaction(c, setup, [admin, mint], { commitment: 'confirmed' });
    const balance = async (account: PublicKey) =>
      (await getAccount(c, account, 'confirmed', tokenProgram)).amount;
    const id = crypto.getRandomValues(new Uint8Array(16));
    const receipt = receiptAddress(buyer.publicKey, id);
    const quote = encodeInventoryQuote({
      buyer: buyer.publicKey,
      treasury,
      mint: mint.publicKey,
      amount,
      requestId: id,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    const instructions = await requestInstructions(c, buyer.publicKey, id, {
      quote,
      signature: signQuote(quote),
      quoteSigner: admin.publicKey,
      tokenProgram,
    });
    const before = await readPool(c);
    assert.ok(before);
    const block = await c.getLatestBlockhash('confirmed');
    const tx = new Transaction({ ...block, feePayer: buyer.publicKey }).add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      ...instructions,
    );
    // Submit the underpayment too so the assertions cover the validator's rollback.
    const signature = await c.sendTransaction(tx, [buyer], { skipPreflight: true });
    const result = await c.confirmTransaction({ ...block, signature }, 'confirmed');
    if (feeMint) {
      const error = payments.errors.find((e) => e.name === 'InsufficientPayment')!;
      assert.deepEqual(result.value.err, { InstructionError: [2, { Custom: error.code }] });
      assert.deepEqual(await readPool(c), before);
      assert.equal(await readReceipt(c, receipt), null);
      assert.equal(await c.getAccountInfo(oracleAddress(before.root, receipt).randomness), null);
      assert.equal(await balance(source), amount);
      assert.equal(await balance(destination), 0n);
      console.log(
        'Fixed inventory rejected the transfer-fee shortfall and preserved pool, receipt, oracle and balances:',
        signature,
      );
    } else {
      assert.equal(result.value.err, null);
      const saved = await readReceipt(c, receipt);
      assert.ok(saved);
      assert.ok(saved.paymentMint.equals(mint.publicKey) && saved.buyer.equals(buyer.publicKey));
      assert.equal(saved.amount.toString(), amount.toString());
      assert.deepEqual(Buffer.from(saved.requestId), Buffer.from(id));
      assert.ok((await readPool(c))?.queue.at(-1)?.equals(receipt));
      assert.equal(await balance(source), 0n);
      assert.equal(await balance(destination), amount);
      console.log(
        'Fixed inventory SPL reservation, treasury received',
        amount.toString(),
        'base units:',
        receipt.toBase58(),
        signature,
      );
    }
  }
}
