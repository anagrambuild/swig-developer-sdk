import bs58 from 'bs58';
import { SwigDeveloperSdkError } from '../core/errors.js';
import type { Amount } from '../types/common.js';

export const ED25519_PROGRAM_ID = 'Ed25519SigVerify111111111111111111111111111';
/** A quote is accepted for this many slots after the slot it was stamped with. */
export const ORACLE_QUOTE_MAX_AGE_SLOTS = 16n;

const MAX_UINT64 = 18_446_744_073_709_551_615n;
const DOMAIN = new TextEncoder().encode('SWIGQT01');
const PUBLIC_KEY_AT = 16;
const MESSAGE_AT = 112;
const HEADER_LEN = 17;
const ENTRY_LEN = 41;
const MAX_ENTRIES = 10;

export interface OracleQuotePrice {
  mint: string;
  usdRate: bigint;
  usdShift: number;
}

/** A signed USD price quote for the SignV2 of a role with an oracle limit. */
export interface OracleQuote {
  /** The ed25519 instruction data to place before SignV2, unmodified. */
  instructionData: Uint8Array;
  signer: string;
  slot: bigint;
  /** The last slot at which the program still accepts the quote. */
  expiresAfterSlot: bigint;
  prices: OracleQuotePrice[];
  /** Mints in the request the service did not price; spending them fails on chain. */
  omittedMints: string[];
}

export function parseOracleQuote(value: unknown): OracleQuote {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw invalid('the response is not an object');
  const response = value as Record<string, unknown>;
  if (response.programId !== ED25519_PROGRAM_ID)
    throw invalid('the instruction is not for the ed25519 program');
  if (typeof response.instructionData !== 'string')
    throw invalid('instructionData is missing');
  const data = base64ToBytes(response.instructionData);
  const message = data.subarray(MESSAGE_AT);
  const header = [
    [0, 1],
    [1, 0],
    [2, 48],
    [4, 0xffff],
    [6, PUBLIC_KEY_AT],
    [8, 0xffff],
    [10, MESSAGE_AT],
    [12, message.length],
    [14, 0xffff],
  ];
  if (
    data.length < MESSAGE_AT + HEADER_LEN ||
    header.some(([offset, expected]) =>
      offset < 2 ? data[offset] !== expected : u16(data, offset) !== expected,
    )
  )
    throw invalid('the instruction does not have the single-signature layout');
  if (!DOMAIN.every((byte, index) => message[index] === byte))
    throw invalid('the message is not a Swig quote');
  const count = message[16];
  if (count < 1 || count > MAX_ENTRIES)
    throw invalid('the quote must price 1 to 10 mints');
  if (message.length !== HEADER_LEN + ENTRY_LEN * count)
    throw invalid('the message length does not match its entries');

  const prices: OracleQuotePrice[] = [];
  for (let index = 0; index < count; index++) {
    const start = HEADER_LEN + ENTRY_LEN * index;
    const usdShift = message[start + 40];
    if (usdShift < 1 || usdShift > 63)
      throw invalid('a price shift is out of range');
    prices.push({
      mint: bs58.encode(message.subarray(start, start + 32)),
      usdRate: u64(message, start + 32),
      usdShift,
    });
  }
  const mints = new Set(prices.map((price) => price.mint));
  if (mints.size !== prices.length) throw invalid('a mint is priced twice');

  const omittedMints = response.omittedMints ?? [];
  if (
    !Array.isArray(omittedMints) ||
    omittedMints.some(
      (mint) =>
        typeof mint !== 'string' || !isPublicKey(mint) || mints.has(mint),
    )
  )
    throw invalid('omittedMints must be public keys the quote does not price');

  const slot = u64(message, 8);
  return {
    instructionData: data,
    signer: bs58.encode(data.subarray(PUBLIC_KEY_AT, PUBLIC_KEY_AT + 32)),
    slot,
    expiresAfterSlot: slot + ORACLE_QUOTE_MAX_AGE_SLOTS,
    prices,
    omittedMints: omittedMints as string[],
  };
}

/** The micro-USD the program charges for spending `amount` base units of `mint`. */
export function oracleQuoteCharge(
  quote: OracleQuote,
  mint: string,
  amount: Amount,
): bigint {
  const price = quote.prices.find((entry) => entry.mint === mint);
  if (!price)
    throw new SwigDeveloperSdkError(
      `The quote does not price ${mint}; spending it would fail on chain`,
      'ORACLE_MINT_NOT_QUOTED',
      400,
    );
  const units = BigInt(amount);
  if (units < 0n || units > MAX_UINT64)
    throw new Error('amount must fit in an unsigned 64-bit integer');
  const divisor = 1n << BigInt(price.usdShift);
  const charge = (units * price.usdRate + divisor - 1n) / divisor;
  if (charge > MAX_UINT64)
    throw new SwigDeveloperSdkError(
      'The spend is worth more micro-USD than fits in 64 bits',
      'ORACLE_VALUE_TOO_LARGE',
      400,
    );
  return charge;
}

/** Whether the program accepts the quote in a transaction landing at `slot`. */
export function isOracleQuoteFresh(
  quote: OracleQuote,
  slot: bigint | number,
): boolean {
  const current = BigInt(slot);
  return quote.slot <= current && current <= quote.expiresAfterSlot;
}

function invalid(reason: string): SwigDeveloperSdkError {
  return new SwigDeveloperSdkError(
    `Invalid oracle quote: ${reason}`,
    'ORACLE_QUOTE_INVALID',
    502,
  );
}

function u16(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function u64(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let index = 7; index >= 0; index--)
    value = (value << 8n) | BigInt(bytes[offset + index]);
  return value;
}

function isPublicKey(value: string): boolean {
  try {
    return bs58.decode(value).length === 32;
  } catch {
    return false;
  }
}

function base64ToBytes(value: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw invalid('instructionData is not base64');
  }
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
