import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';

export const SHARE_SUPPLY = 1_000_000n;

export function vaultAddresses(programId, nftMint) {
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from('vault'), nftMint.toBuffer()], programId);
  return { vault, escrow: getAssociatedTokenAddressSync(nftMint, vault, true) };
}

// Wallet accounts are the signer's classic SPL token accounts on both instructions.
export function vaultInstruction(action, { programId, wallet, nftMint, shareMint, walletNft, walletShares }) {
  const { vault, escrow } = vaultAddresses(programId, nftMint);
  const lock = action === 'lock';
  if (!lock && action !== 'redeem') throw new Error('Expected lock or redeem');
  const keys = [
    { pubkey: wallet, isSigner: true, isWritable: lock },
    { pubkey: nftMint, isSigner: false, isWritable: false },
    ...[vault, escrow, shareMint, walletNft, walletShares].map(pubkey => ({
      pubkey, isSigner: false, isWritable: true
    })),
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ...(lock ? [{ pubkey: SystemProgram.programId, isSigner: false, isWritable: false }] : [])
  ];
  return new TransactionInstruction({ programId, keys, data: Buffer.from([lock ? 0 : 1]) });
}
