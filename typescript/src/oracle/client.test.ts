import { expect, test } from 'bun:test';
import fixture from '../../../test-fixtures/oracle/quote-response-reference.json';
import { SwigDeveloperSdkError } from '../core/errors.js';
import { HttpClient } from '../core/http.js';
import { OracleClient } from './client.js';

const request = {
  swigConfigAddress: 'config',
  writableAccounts: ['config', 'wallet'],
};

function client(post: (path: string, body: unknown) => Promise<unknown>) {
  return new OracleClient({ post } as never, 'devnet');
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SwigDeveloperSdkError);
    return (error as SwigDeveloperSdkError).code;
  }
  throw new Error('expected a rejection');
}

test('requests a quote for the writable accounts on the client network', async () => {
  const calls: Array<{ path: string; body: unknown }> = [];
  const quote = await client(async (path, body) => {
    calls.push({ path, body });
    return fixture;
  }).getQuote(request);

  expect(calls).toEqual([
    {
      path: '/wallet/api/oracle/quotes',
      body: {
        network: 'NETWORK_DEVNET',
        swigConfigAddress: 'config',
        writableAccounts: ['config', 'wallet'],
      },
    },
  ]);
  expect(quote.slot).toBe(400_000_000n);
});

/** The quote client over the real HTTP client, answered with the gateway's error body. */
function gateway(status: number, grpcCode: number, calls: { count: number }) {
  return new OracleClient(
    new HttpClient({
      apiKey: 'test-key',
      baseUrl: 'https://gateway.invalid',
      retry: { maxRetries: 2, retryDelay: 0, backoffMultiplier: 1 },
      fetch: (async () => {
        calls.count += 1;
        return new Response(
          JSON.stringify({
            error_code: `HTTP_${status}`,
            code: grpcCode,
            message: 'reason',
            details: [],
          }),
          { status, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    }),
    'devnet',
  );
}

test("names the quote endpoint's failures as the gateway reports them, without retrying", async () => {
  for (const [status, grpcCode, code] of [
    [403, 7, 'ORACLE_PLAN_REQUIRED'],
    [400, 9, 'ORACLE_QUOTE_NOT_AVAILABLE'],
    [400, 3, 'ORACLE_QUOTE_INVALID_REQUEST'],
    [429, 8, 'ORACLE_QUOTE_RATE_LIMITED'],
    [503, 14, 'ORACLE_QUOTE_UNAVAILABLE'],
    [401, 16, 'HTTP_401'],
  ] as const) {
    const calls = { count: 0 };
    expect(
      await codeOf(gateway(status, grpcCode, calls).getQuote(request)),
    ).toBe(code);
    expect(calls.count).toBe(1);
  }
});

test('refuses a request the endpoint would refuse, before sending it', async () => {
  const unreachable = async () => {
    throw new Error('transport must not be called');
  };
  await expect(
    new OracleClient({ post: unreachable } as never).getQuote(request),
  ).rejects.toThrow('network is required');
  await expect(
    client(unreachable).getQuote({ ...request, writableAccounts: [] }),
  ).rejects.toThrow('1 to 100');
  await expect(
    client(unreachable).getQuote({
      ...request,
      writableAccounts: Array.from({ length: 101 }, (_, index) => `${index}`),
    }),
  ).rejects.toThrow('1 to 100');
});
