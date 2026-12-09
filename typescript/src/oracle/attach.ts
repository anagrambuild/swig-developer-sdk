import {
  Message,
  MessageV0,
  PublicKey,
  VersionedTransaction,
  type MessageCompiledInstruction,
} from '@solana/web3.js';
import { SWIG_PROGRAM_ADDRESS_STRING } from '@swig-wallet/lib';
import bs58 from 'bs58';
import { SwigDeveloperSdkError } from '../core/errors.js';
import type { PreparedTransaction } from '../types/transaction.js';
import { ED25519_PROGRAM_ID, type OracleQuote } from './quote.js';

const SECP256R1_PROGRAM_ID = 'Secp256r1SigVerify1111111111111111111111111';
const PACKET_DATA_SIZE = 1232;
const MAX_ACCOUNT_KEYS = 256;
const QUOTE_DOMAIN_AT = 112;

/**
 * Places the quote immediately before the first SignV2, or before the secp256r1
 * instruction that SignV2 reads right before itself, so the program finds it as the
 * nearest preceding ed25519 instruction. A quote already there is replaced. Attach
 * before adding signatures: the quote changes the message every signer signs.
 */
export function attachOracleQuote(
  prepared: PreparedTransaction,
  quote: OracleQuote,
): PreparedTransaction {
  const transaction = VersionedTransaction.deserialize(
    base64ToBytes(prepared.transaction),
  );
  if (
    transaction.signatures.some((signature) =>
      signature.some((byte) => byte !== 0),
    )
  )
    throw oracleError(
      'ORACLE_TRANSACTION_SIGNED',
      'Attach the oracle quote before signing the transaction',
    );
  const message = transaction.message;
  const keys = message.staticAccountKeys.map((key) => key.toBase58());
  const instructions: MessageCompiledInstruction[] =
    message.compiledInstructions.map((instruction) => ({
      programIdIndex: instruction.programIdIndex,
      accountKeyIndexes: [...instruction.accountKeyIndexes],
      data: Uint8Array.from(instruction.data),
    }));
  const signV2 = instructions.findIndex(
    (instruction) =>
      keys[instruction.programIdIndex] === SWIG_PROGRAM_ADDRESS_STRING &&
      instruction.data[0] === 11 &&
      instruction.data[1] === 0,
  );
  if (signV2 < 0)
    throw oracleError(
      'ORACLE_SIGN_V2_MISSING',
      'The transaction has no SignV2 instruction to quote',
    );
  const at =
    signV2 > 0 &&
    keys[instructions[signV2 - 1].programIdIndex] === SECP256R1_PROGRAM_ID
      ? signV2 - 1
      : signV2;
  const header = { ...message.header };
  const previous = instructions[at - 1];
  if (previous && isQuote(keys, previous)) {
    previous.data = quote.instructionData;
  } else {
    let programIdIndex = keys.indexOf(ED25519_PROGRAM_ID);
    if (programIdIndex < 0) {
      // A new read-only unsigned key goes last among the static keys; v0 indexes into
      // address lookup tables come after the static keys, so they move up by one.
      programIdIndex = keys.length;
      for (const instruction of instructions)
        instruction.accountKeyIndexes = instruction.accountKeyIndexes.map(
          (index) => (index >= programIdIndex ? index + 1 : index),
        );
      keys.push(ED25519_PROGRAM_ID);
      header.numReadonlyUnsignedAccounts += 1;
    }
    instructions.splice(at, 0, {
      programIdIndex,
      accountKeyIndexes: [],
      data: quote.instructionData,
    });
  }

  const lookups = message.addressTableLookups;
  const lookupKeys = lookups.reduce(
    (count, lookup) =>
      count + lookup.writableIndexes.length + lookup.readonlyIndexes.length,
    0,
  );
  if (keys.length + lookupKeys > MAX_ACCOUNT_KEYS)
    throw oracleError(
      'ORACLE_TRANSACTION_TOO_LARGE',
      'The transaction has no room for the oracle quote program',
    );
  const staticAccountKeys = keys.map((key) => new PublicKey(key));
  const rebuilt =
    message.version === 'legacy'
      ? new Message({
          header,
          accountKeys: staticAccountKeys,
          recentBlockhash: message.recentBlockhash,
          instructions: instructions.map((instruction) => ({
            programIdIndex: instruction.programIdIndex,
            accounts: instruction.accountKeyIndexes,
            data: bs58.encode(instruction.data),
          })),
        })
      : new MessageV0({
          header,
          staticAccountKeys,
          recentBlockhash: message.recentBlockhash,
          compiledInstructions: instructions,
          addressTableLookups: lookups,
        });
  let bytes: Uint8Array;
  try {
    bytes = new VersionedTransaction(
      rebuilt,
      Array.from(
        { length: header.numRequiredSignatures },
        () => new Uint8Array(64),
      ),
    ).serialize();
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    bytes = new Uint8Array(PACKET_DATA_SIZE + 1);
  }
  if (bytes.length > PACKET_DATA_SIZE)
    throw oracleError(
      'ORACLE_TRANSACTION_TOO_LARGE',
      `The transaction is over ${PACKET_DATA_SIZE} bytes with the oracle quote`,
    );
  return {
    ...prepared,
    transaction: bytesToBase64(bytes),
    oracleQuote: quote,
  };
}

function isQuote(
  keys: string[],
  instruction: MessageCompiledInstruction,
): boolean {
  return (
    keys[instruction.programIdIndex] === ED25519_PROGRAM_ID &&
    new TextDecoder().decode(
      instruction.data.subarray(QUOTE_DOMAIN_AT, QUOTE_DOMAIN_AT + 8),
    ) === 'SWIGQT01'
  );
}

function oracleError(code: string, message: string): SwigDeveloperSdkError {
  return new SwigDeveloperSdkError(message, code, 400);
}

function base64ToBytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
