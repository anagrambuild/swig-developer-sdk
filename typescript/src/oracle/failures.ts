import { VersionedTransaction } from '@solana/web3.js';
import { SWIG_PROGRAM_ADDRESS_STRING } from '@swig-wallet/lib';

export interface SwigOracleFailure {
  code: string;
  message: string;
}

const FAILURES: Record<number, SwigOracleFailure> = {
  3040: {
    code: 'ORACLE_QUOTE_MISSING',
    message:
      'No signed quote precedes the Swig instruction; attach one with attachOracleQuote',
  },
  3041: {
    code: 'ORACLE_QUOTE_MALFORMED',
    message:
      'The quote instruction was modified; send the service bytes unchanged',
  },
  3042: {
    code: 'ORACLE_QUOTE_UNTRUSTED_SIGNER',
    message:
      'The program does not trust the quote signer: check the network, and that no other ed25519 instruction sits between the quote and the Swig instruction',
  },
  3043: {
    code: 'ORACLE_QUOTE_STALE',
    message:
      'The quote expired before the transaction landed; refresh it, sign again and resend',
  },
  3044: {
    code: 'ORACLE_MINT_NOT_QUOTED',
    message: 'The transaction spends a mint the quote does not price',
  },
  3045: {
    code: 'ORACLE_VALUE_TOO_LARGE',
    message: 'The spend is worth more micro-USD than fits in 64 bits',
  },
  3046: {
    code: 'ORACLE_LIMIT_EXCEEDED',
    message: "The spend is worth more than the role's remaining USD budget",
  },
  91: {
    code: 'DEVELOPER_ACCOUNT_WRITABLE',
    message: 'The Developer Account must be read-only in the transaction',
  },
  92: {
    code: 'DEVELOPER_ACCOUNT_INVALID',
    message: 'The Developer Account is not a valid registry account',
  },
  93: {
    code: 'DEVELOPER_ACCOUNT_EXPIRED',
    message: "The organization's Developer Account has expired; renew the plan",
  },
  94: {
    code: 'DEVELOPER_TIER_INSUFFICIENT',
    message: 'Oracle USD limits need a Pro, Ultra or Enterprise plan',
  },
  95: {
    code: 'DEVELOPER_SIGNER_UNSET',
    message:
      'Register a developer signer for the Developer Account in the dashboard',
  },
  96: {
    code: 'DEVELOPER_SIGNER_MISMATCH',
    message:
      'The developer signer in the transaction is not the registered one; prepare it again',
  },
  97: {
    code: 'DEVELOPER_SIGNATURE_MISSING',
    message: 'The developer signer did not sign the transaction',
  },
  98: {
    code: 'ORACLE_ACCOUNTS_MISSING',
    message: 'The Swig instruction lacks the oracle accounts; prepare it again',
  },
};

/**
 * Explains why a submitted transaction failed when a Swig instruction refused it for its oracle
 * limit. `transaction` is the base64 transaction as submitted; `error` is the `err` value RPC
 * reports for it, e.g. from `getSignatureStatuses` or `simulateTransaction`
 * (`{ InstructionError: [index, { Custom: code }] }`). Anything else gives `undefined`.
 */
export function decodeSwigOracleFailure(
  transaction: string,
  error: unknown,
): SwigOracleFailure | undefined {
  const failed =
    typeof error === 'object' && error !== null
      ? (error as { InstructionError?: unknown }).InstructionError
      : undefined;
  if (!Array.isArray(failed) || failed.length !== 2) return undefined;
  const [index, detail] = failed as [unknown, unknown];
  const code =
    typeof detail === 'object' && detail !== null
      ? (detail as { Custom?: unknown }).Custom
      : undefined;
  if (typeof index !== 'number' || typeof code !== 'number') return undefined;
  let message: VersionedTransaction['message'];
  try {
    message = VersionedTransaction.deserialize(
      Uint8Array.from(atob(transaction), (character) =>
        character.charCodeAt(0),
      ),
    ).message;
  } catch {
    return undefined;
  }
  const instruction = message.compiledInstructions[index];
  const program = instruction
    ? message.staticAccountKeys[instruction.programIdIndex]?.toBase58()
    : undefined;
  return program === SWIG_PROGRAM_ADDRESS_STRING ? FAILURES[code] : undefined;
}
