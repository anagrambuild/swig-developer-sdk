import {
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { SWIG_PROGRAM_ADDRESS_STRING } from '@swig-wallet/lib';
import { expect, test } from 'bun:test';
import { decodeSwigOracleFailure } from './failures.js';
import { ED25519_PROGRAM_ID } from './quote.js';

const transaction = Buffer.from(
  new VersionedTransaction(
    new TransactionMessage({
      payerKey: Keypair.generate().publicKey,
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      instructions: [
        new TransactionInstruction({
          programId: new PublicKey(ED25519_PROGRAM_ID),
          keys: [],
          data: Buffer.from([1]),
        }),
        new TransactionInstruction({
          programId: new PublicKey(SWIG_PROGRAM_ADDRESS_STRING),
          keys: [],
          data: Buffer.from([11, 0]),
        }),
      ],
    }).compileToLegacyMessage(),
  ).serialize(),
).toString('base64');

test('explains oracle-limit failures of the Swig instruction', () => {
  expect(
    decodeSwigOracleFailure(transaction, {
      InstructionError: [1, { Custom: 3043 }],
    })?.code,
  ).toBe('ORACLE_QUOTE_STALE');
  expect(
    decodeSwigOracleFailure(transaction, {
      InstructionError: [1, { Custom: 97 }],
    })?.code,
  ).toBe('DEVELOPER_SIGNATURE_MISSING');
});

test('leaves other failures alone', () => {
  for (const error of [
    { InstructionError: [0, { Custom: 3043 }] },
    { InstructionError: [1, { Custom: 1 }] },
    { InstructionError: [1, 'InvalidAccountData'] },
    { InstructionError: [5, { Custom: 3043 }] },
    'AccountNotFound',
    null,
  ])
    expect(decodeSwigOracleFailure(transaction, error)).toBeUndefined();
});

test('gives nothing for a transaction it cannot read', () => {
  const stale = { InstructionError: [1, { Custom: 3043 }] };
  for (const unreadable of ['!!!', btoa('not a transaction'), ''])
    expect(decodeSwigOracleFailure(unreadable, stale)).toBeUndefined();
});
