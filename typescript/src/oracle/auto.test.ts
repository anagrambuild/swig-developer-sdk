import {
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
import { HttpClient } from '../core/http.js';
import type { PreparedTransaction } from '../types/transaction.js';
import { WalletsClient } from '../wallets/client.js';
import { OracleClient } from './client.js';
import { ED25519_PROGRAM_ID } from './quote.js';

const [feePayer, requester, config, wallet, developerAccount, K] = Array.from(
  { length: 6 },
  () => Keypair.generate().publicKey,
);
const requirement = {
  swigConfigAddress: config.toBase58(),
  writableAccounts: [config.toBase58(), wallet.toBase58()],
  developerAccount: developerAccount.toBase58(),
  developerSigner: K.toBase58(),
};
const unsigned = Buffer.from(
  new VersionedTransaction(
    new TransactionMessage({
      payerKey: feePayer,
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      instructions: [
        new TransactionInstruction({
          programId: new PublicKey(SWIG_PROGRAM_ADDRESS_STRING),
          keys: [
            { pubkey: config, isSigner: false, isWritable: true },
            { pubkey: wallet, isSigner: false, isWritable: true },
            { pubkey: requester, isSigner: true, isWritable: false },
            {
              pubkey: SYSVAR_INSTRUCTIONS_PUBKEY,
              isSigner: false,
              isWritable: false,
            },
            { pubkey: developerAccount, isSigner: false, isWritable: false },
            { pubkey: K, isSigner: true, isWritable: false },
          ],
          data: Buffer.from([11, 0, 1]),
        }),
      ],
    }).compileToLegacyMessage(),
  ).serialize(),
).toString('base64');

function backend(
  prepared: Record<string, unknown>,
  quote: () => Promise<unknown> = async () => fixture,
) {
  const calls: Array<{ path: string; body: unknown }> = [];
  const wallets = new WalletsClient(
    {
      post: async (path: string, body: unknown) => {
        calls.push({ path, body });
        return path === '/wallet/api/oracle/quotes' ? quote() : prepared;
      },
    } as never,
    'devnet',
  );
  return {
    calls,
    wallet: wallets.use(config.toBase58(), {
      requesterAuthority: { ed25519: { publicKey: requester.toBase58() } },
    }),
  };
}

const prepared = {
  transaction: unsigned,
  network: 'NETWORK_DEVNET',
  signatureRequests: [],
  oracleQuoteRequirement: requirement,
};

async function rejection(
  promise: Promise<unknown>,
): Promise<SwigDeveloperSdkError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SwigDeveloperSdkError);
    return error as SwigDeveloperSdkError;
  }
  throw new Error('expected a rejection');
}

function programs(result: PreparedTransaction): string[] {
  const message = VersionedTransaction.deserialize(
    Buffer.from(result.transaction, 'base64'),
  ).message;
  return message.compiledInstructions.map((instruction) =>
    message.staticAccountKeys[instruction.programIdIndex].toBase58(),
  );
}

test('a spend by an oracle-limited role comes back with a fresh quote attached', async () => {
  const { calls, wallet: handle } = backend(prepared);
  const result = await handle.transfer.sol({
    feePayer: feePayer.toBase58(),
    destination: Keypair.generate().publicKey.toBase58(),
    amount: 1_000_000n,
  });

  expect(calls.map((call) => call.path)).toEqual([
    '/transaction/transfer/sol',
    '/wallet/api/oracle/quotes',
  ]);
  expect(calls[1].body).toEqual({
    network: 'NETWORK_DEVNET',
    swigConfigAddress: requirement.swigConfigAddress,
    writableAccounts: requirement.writableAccounts,
  });
  expect(result.oracleQuoteRequirement).toEqual(requirement);
  expect(result.oracleQuote?.slot).toBe(400_000_000n);
  expect(programs(result)).toEqual([
    ED25519_PROGRAM_ID,
    SWIG_PROGRAM_ADDRESS_STRING,
  ]);
});

test('defer, or a role without an oracle limit, makes no quote call', async () => {
  for (const [response, oracleQuote] of [
    [prepared, 'defer'],
    [{ ...prepared, oracleQuoteRequirement: undefined }, undefined],
  ] as const) {
    const { calls, wallet: handle } = backend(response);
    const result = await handle.transfer.sol({
      feePayer: feePayer.toBase58(),
      destination: Keypair.generate().publicKey.toBase58(),
      amount: 1n,
      oracleQuote,
    });
    expect(calls).toHaveLength(1);
    expect(result.transaction).toBe(unsigned);
    expect(result.oracleQuote).toBeUndefined();
  }
});

test('a token the quote does not price is refused before signing, with the quoted transaction kept', async () => {
  const { wallet: handle } = backend(prepared);
  const error = await rejection(
    handle.transfer.token({
      feePayer: feePayer.toBase58(),
      mint: Keypair.generate().publicKey.toBase58(),
      destinationOwner: Keypair.generate().publicKey.toBase58(),
      amount: 1n,
    }),
  );

  expect(error.code).toBe('ORACLE_MINT_NOT_QUOTED');
  const kept = (error.details as { prepared: PreparedTransaction }).prepared;
  expect(kept.oracleQuote?.slot).toBe(400_000_000n);
});

test('a quote outage keeps the prepared transaction for a later refresh', async () => {
  const { wallet: handle } = backend(prepared, async () => {
    throw new SwigDeveloperSdkError('try later', 'HTTP_503', 503, {
      code: 14,
      message: 'try later',
    });
  });
  const error = await rejection(
    handle.transfer.sol({
      feePayer: feePayer.toBase58(),
      destination: Keypair.generate().publicKey.toBase58(),
      amount: 1n,
    }),
  );

  expect(error.code).toBe('ORACLE_QUOTE_UNAVAILABLE');
  const kept = (error.details as { prepared: PreparedTransaction }).prepared;
  expect(kept.transaction).toBe(unsigned);
  expect(kept.oracleQuoteRequirement).toEqual(requirement);
  const refreshed = await new OracleClient(
    { post: async () => fixture } as never,
    'devnet',
  ).refreshQuote(kept);
  expect(refreshed.oracleQuote?.slot).toBe(400_000_000n);
});

test('a refused prepare call carries its reason as the error code', async () => {
  const gateway = new HttpClient({
    apiKey: 'test-key',
    baseUrl: 'https://gateway.invalid',
    retry: { maxRetries: 0, retryDelay: 0, backoffMultiplier: 1 },
    fetch: (async () =>
      new Response(
        JSON.stringify({
          error_code: 'HTTP_400',
          code: 9,
          message:
            'developer_signer_unset: register a developer signer for the Developer Account in the dashboard',
          details: [],
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch,
  });
  const error = await rejection(
    new WalletsClient(gateway, 'devnet')
      .use(config.toBase58(), {
        requesterAuthority: { ed25519: { publicKey: requester.toBase58() } },
      })
      .transfer.sol({
        feePayer: feePayer.toBase58(),
        destination: Keypair.generate().publicKey.toBase58(),
        amount: 1n,
      }),
  );

  expect(error.code).toBe('DEVELOPER_SIGNER_UNSET');
  expect(error.grpcCode).toBe(9);
});

test('a batch lists its quoted transaction under who must sign it', async () => {
  const { calls, wallet: handle } = backend({
    network: 'NETWORK_DEVNET',
    transactions: [prepared],
  });
  const result = await handle.prepare({
    feePayer: feePayer.toBase58(),
    operations: [
      {
        type: 'transferSol',
        destination: Keypair.generate().publicKey.toBase58(),
        amount: 1n,
      },
    ],
  });

  expect(calls.map((call) => call.path)).toEqual([
    '/transaction/prepare/batch',
    '/wallet/api/oracle/quotes',
  ]);
  expect(result.transactions[0].oracleQuote?.slot).toBe(400_000_000n);
  expect(result.feePayerOnlyTransactions).toEqual(result.transactions);
  expect(result.clientAuthorityTransactions).toEqual([]);
});

test('an invalid quote requirement is refused', async () => {
  for (const oracleQuoteRequirement of [
    { ...requirement, developerSigner: 'not-a-key' },
    { ...requirement, writableAccounts: [] },
    'nope',
  ]) {
    const { wallet: handle } = backend({ ...prepared, oracleQuoteRequirement });
    await expect(
      handle.transfer.sol({
        feePayer: feePayer.toBase58(),
        destination: Keypair.generate().publicKey.toBase58(),
        amount: 1n,
      }),
    ).rejects.toThrow('invalid oracle quote requirement');
  }
});
