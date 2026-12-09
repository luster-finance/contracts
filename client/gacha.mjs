// Generated from gacha.mts by bun run generate:clients.
import { PublicKey, SystemProgram, SYSVAR_SLOT_HASHES_PUBKEY, TransactionInstruction, } from '@solana/web3.js';
import { Buffer } from 'buffer';
export const INVENTORY_SIZE = 32;
export const inventoryAddress = (programId) => PublicKey.findProgramAddressSync([Buffer.from('coin-gacha-v1')], programId)[0];
export function initializeInstruction(programId, payer) {
    return new TransactionInstruction({
        programId,
        keys: [
            { pubkey: payer, isSigner: true, isWritable: true },
            { pubkey: inventoryAddress(programId), isSigner: false, isWritable: true },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data: Buffer.from([10]),
    });
}
export function drawInstruction(programId, recipient, expectedCount) {
    if (!Number.isInteger(expectedCount) || expectedCount < 0 || expectedCount >= INVENTORY_SIZE) {
        throw new RangeError('Expected an available draw number');
    }
    return new TransactionInstruction({
        programId,
        keys: [
            { pubkey: recipient, isSigner: true, isWritable: false },
            { pubkey: inventoryAddress(programId), isSigner: false, isWritable: true },
            { pubkey: SYSVAR_SLOT_HASHES_PUBKEY, isSigner: false, isWritable: false },
        ],
        data: Buffer.from([11, expectedCount]),
    });
}
export function decodeInventory(programId, account) {
    if (!account ||
        !account.owner.equals(programId) ||
        account.data.length !== 2 + INVENTORY_SIZE * 33 ||
        account.data[0] !== 1 ||
        account.data[1] > INVENTORY_SIZE)
        throw new Error('Invalid inventory');
    const assignments = [];
    for (let i = 0; i < INVENTORY_SIZE; i++) {
        const offset = 2 + i * 33;
        const draw = account.data[offset];
        if (draw)
            assignments.push({
                draw,
                coin: i + 1,
                recipient: new PublicKey(account.data.subarray(offset + 1, offset + 33)).toBase58(),
            });
    }
    return { count: account.data[1], remaining: INVENTORY_SIZE - account.data[1], assignments };
}
