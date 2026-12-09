import { expect, test } from 'bun:test';
import fixture from '../../../test-fixtures/oracle/quote-response-reference.json';
import { SwigDeveloperSdkError } from '../core/errors.js';
import {
  isOracleQuoteFresh,
  oracleQuoteCharge,
  parseOracleQuote,
} from './quote.js';

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

function bytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function base64(data: Uint8Array): string {
  let binary = '';
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function withData(mutate: (data: Uint8Array) => Uint8Array | void) {
  const data = bytes(fixture.instructionData);
  return { ...fixture, instructionData: base64(mutate(data) ?? data) };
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

test('parses the reference quote', () => {
  const quote = parseOracleQuote(fixture);

  expect(quote.signer).toBe('GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB');
  expect(quote.slot).toBe(400_000_000n);
  expect(quote.expiresAfterSlot).toBe(400_000_016n);
  expect(quote.prices).toEqual([
    { mint: WSOL, usdRate: 40_757_576_640_696n, usdShift: 49 },
    { mint: USDC, usdRate: 549_645_862_857n, usdShift: 39 },
    { mint: BONK, usdRate: 8_479_984n, usdShift: 36 },
  ]);
  expect(quote.omittedMints).toEqual([]);
  expect(quote.instructionData).toEqual(bytes(fixture.instructionData));
});

test('charges what the program charges, rounded up', () => {
  const quote = parseOracleQuote(fixture);

  expect(oracleQuoteCharge(quote, WSOL, 1_000_000_000n)).toBe(72_400_001n);
  expect(oracleQuoteCharge(quote, USDC, 1_000_000)).toBe(999_801n);
  expect(oracleQuoteCharge(quote, BONK, '100000000000')).toBe(12_340_001n);
  expect(oracleQuoteCharge(quote, WSOL, 0)).toBe(0n);
  expectCode(
    () => oracleQuoteCharge(quote, 'unpriced', 1),
    'ORACLE_MINT_NOT_QUOTED',
  );
  const expensive = {
    ...quote,
    prices: [{ mint: WSOL, usdRate: 1n << 62n, usdShift: 1 }],
  };
  expectCode(
    () => oracleQuoteCharge(expensive, WSOL, 18_446_744_073_709_551_615n),
    'ORACLE_VALUE_TOO_LARGE',
  );
});

test('a quote is fresh from its slot through 16 slots later', () => {
  const quote = parseOracleQuote(fixture);

  expect(isOracleQuoteFresh(quote, 400_000_000)).toBe(true);
  expect(isOracleQuoteFresh(quote, 400_000_016n)).toBe(true);
  expect(isOracleQuoteFresh(quote, 400_000_017)).toBe(false);
  expect(isOracleQuoteFresh(quote, 399_999_999)).toBe(false);
});

test('refuses anything but the single-signature quote layout', () => {
  const firstMint = 112 + 17;
  const cases: unknown[] = [
    null,
    { ...fixture, programId: WSOL },
    { ...fixture, instructionData: '!!!' },
    { ...fixture, instructionData: undefined },
    withData((data) => {
      data[0] = 2;
    }),
    withData((data) => {
      data[2] = 49;
    }),
    withData((data) => {
      data[4] = 0;
    }),
    withData((data) => {
      data[12] ^= 1;
    }),
    withData((data) => {
      data[112] ^= 1;
    }),
    withData((data) => {
      data[128] = 0;
    }),
    withData((data) => {
      data[128] = 11;
    }),
    withData((data) => {
      const shorter = data.slice(0, -1);
      shorter[12] -= 1;
      return shorter;
    }),
    withData((data) => {
      data[firstMint + 40] = 0;
    }),
    withData((data) => {
      data[firstMint + 40] = 64;
    }),
    withData((data) => {
      data.copyWithin(firstMint + 41, firstMint, firstMint + 32);
    }),
    { ...fixture, omittedMints: ['not-a-key'] },
    { ...fixture, omittedMints: [WSOL] },
    { ...fixture, omittedMints: 'nope' },
  ];
  for (const value of cases)
    expectCode(() => parseOracleQuote(value), 'ORACLE_QUOTE_INVALID');
});
