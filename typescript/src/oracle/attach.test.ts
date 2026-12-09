import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { SWIG_PROGRAM_ADDRESS_STRING } from '@swig-wallet/lib';
import { expect, test } from 'bun:test';
import fixture from '../../../test-fixtures/oracle/quote-response-reference.json';
import { SwigDeveloperSdkError } from '../core/errors.js';
import type { PreparedTransaction } from '../types/transaction.js';
import { attachOracleQuote } from './attach.js';
import { ED25519_PROGRAM_ID, parseOracleQuote } from './quote.js';

const SWIG = new PublicKey(SWIG_PROGRAM_ADDRESS_STRING);
const SECP256R1 = new PublicKey('Secp256r1SigVerify1111111111111111111111111');
const BLOCKHASH = Keypair.generate().publicKey.toBase58();
const quote = parseOracleQuote(fixture);
const [feePayer, requester, config, wallet, recipient, developerAccount, K] =
  Array.from({ length: 7 }, () => Keypair.generate().publicKey);

function signV2(extra: PublicKey[] = []): TransactionInstruction {
  return new TransactionInstruction({
    programId: SWIG,
    keys: [
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: wallet, isSigner: false, isWritable: true },
      { pubkey: requester, isSigner: true, isWritable: false },
      ...extra.map((pubkey) => ({
        pubkey,
        isSigner: false,
        isWritable: true,
      })),
      {
        pubkey: SYSVAR_INSTRUCTIONS_PUBKEY,
        isSigner: false,
        isWritable: false,
      },
      { pubkey: developerAccount, isSigner: false, isWritable: false },
      { pubkey: K, isSigner: true, isWritable: false },
    ],
    data: Buffer.from([11, 0, 1, 2, 3]),
  });
}

function prepared(transaction: VersionedTransaction): PreparedTransaction {
  return {
    transaction: Buffer.from(transaction.serialize()).toString('base64'),
    signatureRequests: [],
  };
}

function legacy(instructions: TransactionInstruction[]): PreparedTransaction {
  return prepared(
    new VersionedTransaction(
      new TransactionMessage({
        payerKey: feePayer,
        recentBlockhash: BLOCKHASH,
        instructions,
      }).compileToLegacyMessage(),
    ),
  );
}

function decode(result: PreparedTransaction) {
  return VersionedTransaction.deserialize(
    Buffer.from(result.transaction, 'base64'),
  );
}

function programs(transaction: VersionedTransaction): string[] {
  const message = transaction.message;
  return message.compiledInstructions.map((instruction) =>
    message.staticAccountKeys[instruction.programIdIndex].toBase58(),
  );
}

function expectCode(run: () => unknown, code: string) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SwigDeveloperSdkError);
    expect((error as SwigDeveloperSdkError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

test('inserts the quote right before SignV2 as a read-only unsigned program', () => {
  const before = legacy([signV2([recipient])]);
  const result = attachOracleQuote(before, quote);
  const original = decode(before).message;
  const attached = decode(result).message;

  expect(programs(decode(result))).toEqual([
    ED25519_PROGRAM_ID,
    SWIG_PROGRAM_ADDRESS_STRING,
  ]);
  expect(attached.compiledInstructions[0].accountKeyIndexes).toEqual([]);
  expect(attached.compiledInstructions[0].data).toEqual(quote.instructionData);
  expect(attached.compiledInstructions[1]).toEqual(
    original.compiledInstructions[0],
  );
  expect(attached.header).toEqual({
    ...original.header,
    numReadonlyUnsignedAccounts:
      original.header.numReadonlyUnsignedAccounts + 1,
  });
  expect(attached.staticAccountKeys.at(-1)?.toBase58()).toBe(
    ED25519_PROGRAM_ID,
  );
  expect(result.oracleQuote).toBe(quote);
});

test('places the quote before the secp256r1 instruction SignV2 reads right before it', () => {
  const verify = new TransactionInstruction({
    programId: SECP256R1,
    keys: [],
    data: Buffer.from([1, 0]),
  });
  const result = attachOracleQuote(
    legacy([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }),
      verify,
      signV2(),
    ]),
    quote,
  );

  expect(programs(decode(result))).toEqual([
    ComputeBudgetProgram.programId.toBase58(),
    ED25519_PROGRAM_ID,
    SECP256R1.toBase58(),
    SWIG_PROGRAM_ADDRESS_STRING,
  ]);
});

test('refreshing replaces the quote in place', () => {
  const once = attachOracleQuote(legacy([signV2()]), quote);
  const newer = { ...quote, instructionData: quote.instructionData.slice() };
  newer.instructionData[200] ^= 1;
  const twice = attachOracleQuote(once, newer);
  const message = decode(twice).message;

  expect(programs(decode(twice))).toEqual([
    ED25519_PROGRAM_ID,
    SWIG_PROGRAM_ADDRESS_STRING,
  ]);
  expect(message.compiledInstructions[0].data).toEqual(newer.instructionData);
  expect(message.staticAccountKeys).toEqual(
    decode(once).message.staticAccountKeys,
  );
});

test('refreshing in front of a secp256r1 instruction keeps it right before SignV2', () => {
  const verify = new TransactionInstruction({
    programId: SECP256R1,
    keys: [],
    data: Buffer.from([1, 0, 9, 9]),
  });
  const once = attachOracleQuote(legacy([verify, signV2()]), quote);
  const newer = { ...quote, instructionData: quote.instructionData.slice() };
  newer.instructionData[200] ^= 1;
  const twice = attachOracleQuote(once, newer);
  const message = decode(twice).message;

  expect(programs(decode(twice))).toEqual([
    ED25519_PROGRAM_ID,
    SECP256R1.toBase58(),
    SWIG_PROGRAM_ADDRESS_STRING,
  ]);
  expect(message.compiledInstructions[0].data).toEqual(newer.instructionData);
  expect(message.compiledInstructions[1].data).toEqual(
    Uint8Array.from([1, 0, 9, 9]),
  );
  expect(message.staticAccountKeys).toEqual(
    decode(once).message.staticAccountKeys,
  );
});

test('reuses an ed25519 program key the transaction already has', () => {
  const unrelated = new TransactionInstruction({
    programId: new PublicKey(ED25519_PROGRAM_ID),
    keys: [],
    data: Buffer.from([0, 0]),
  });
  const before = legacy([unrelated, signV2()]);
  const result = attachOracleQuote(before, quote);

  expect(programs(decode(result))).toEqual([
    ED25519_PROGRAM_ID,
    ED25519_PROGRAM_ID,
    SWIG_PROGRAM_ADDRESS_STRING,
  ]);
  expect(decode(result).message.compiledInstructions[1].data).toEqual(
    quote.instructionData,
  );
  expect(decode(result).message.header).toEqual(decode(before).message.header);
  expect(decode(result).message.staticAccountKeys).toEqual(
    decode(before).message.staticAccountKeys,
  );
});

test('keeps address lookup table accounts pointing at the same keys', () => {
  const table = new AddressLookupTableAccount({
    key: Keypair.generate().publicKey,
    state: {
      deactivationSlot: BigInt('18446744073709551615'),
      lastExtendedSlot: 0,
      lastExtendedSlotStartIndex: 0,
      addresses: [recipient, Keypair.generate().publicKey],
    },
  });
  const before = prepared(
    new VersionedTransaction(
      new TransactionMessage({
        payerKey: feePayer,
        recentBlockhash: BLOCKHASH,
        instructions: [signV2([recipient])],
      }).compileToV0Message([table]),
    ),
  );
  const keysOf = (result: PreparedTransaction, index: number) => {
    const message = decode(result).message;
    const keys = message.getAccountKeys({
      addressLookupTableAccounts: [table],
    });
    return message.compiledInstructions[index].accountKeyIndexes.map((key) =>
      keys.get(key)?.toBase58(),
    );
  };
  const result = attachOracleQuote(before, quote);

  expect(decode(before).message.addressTableLookups).toHaveLength(1);
  expect(keysOf(result, 1)).toEqual(keysOf(before, 0));
  expect(decode(result).message.addressTableLookups).toEqual(
    decode(before).message.addressTableLookups,
  );
  expect(decode(result).message.header).toEqual({
    ...decode(before).message.header,
    numReadonlyUnsignedAccounts:
      decode(before).message.header.numReadonlyUnsignedAccounts + 1,
  });
});

test('refuses a signed transaction, a transaction without SignV2, and one too large', () => {
  const signed = decode(legacy([signV2()]));
  signed.signatures[0] = new Uint8Array(64).fill(1);
  expectCode(
    () => attachOracleQuote(prepared(signed), quote),
    'ORACLE_TRANSACTION_SIGNED',
  );
  expectCode(
    () =>
      attachOracleQuote(
        legacy([ComputeBudgetProgram.setComputeUnitLimit({ units: 1 })]),
        quote,
      ),
    'ORACLE_SIGN_V2_MISSING',
  );
  const bulky = new TransactionInstruction({
    programId: SWIG,
    keys: [],
    data: Buffer.alloc(650, 7),
  });
  expectCode(
    () => attachOracleQuote(legacy([bulky, signV2()]), quote),
    'ORACLE_TRANSACTION_TOO_LARGE',
  );
});
