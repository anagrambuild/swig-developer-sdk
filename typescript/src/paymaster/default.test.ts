import { expect, test } from 'bun:test';
import { SwigClient } from '../index.js';

const payer = {
  paymasterId: 'payer-a',
  address: '11111111111111111111111111111111',
};

test('reads an absent default without creating a payer', async () => {
  const requests: Request[] = [];
  const sdk = new SwigClient({
    apiKey: 'test',
    baseUrl: 'https://example.test',
    fetch: Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(new Request(input, init));
        return Response.json({});
      },
      { preconnect: fetch.preconnect },
    ),
  });
  expect(await sdk.paymaster.getDefault()).toBeNull();
  expect(requests).toHaveLength(1);
  expect(requests[0]?.method).toBe('GET');
  expect(requests[0]?.url).toBe('https://example.test/paymaster/api/default');
});

test('selects the requested default with authenticated PUT', async () => {
  let captured: Request | undefined;
  const sdk = new SwigClient({
    apiKey: 'test',
    baseUrl: 'https://example.test',
    fetch: Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        captured = new Request(input, init);
        return Response.json({ paymaster: payer });
      },
      { preconnect: fetch.preconnect },
    ),
  });
  expect(
    await sdk.paymaster.setDefault({ paymasterId: payer.paymasterId }),
  ).toEqual(payer);
  if (!captured) throw new Error('Expected a request');
  expect(captured.method).toBe('PUT');
  expect(captured.url).toBe('https://example.test/paymaster/api/default');
  expect(captured.headers.get('authorization')).toBe('Bearer test');
  expect(await captured.json()).toEqual({ paymasterId: payer.paymasterId });
});

test.each([
  { response: null },
  { response: [] },
  { response: { paymaster: {} } },
  { response: { paymaster: { ...payer, address: 'bad' } } },
])('rejects malformed default responses', async ({ response }) => {
  const sdk = new SwigClient({
    apiKey: 'test',
    fetch: Object.assign(async () => Response.json(response), {
      preconnect: fetch.preconnect,
    }),
  });
  await expect(sdk.paymaster.getDefault()).rejects.toThrow();
});

test.each([{}, { paymaster: { ...payer, paymasterId: 'another-payer' } }])(
  'does not report a different or missing payer as successful selection',
  async (response) => {
    const sdk = new SwigClient({
      apiKey: 'test',
      fetch: Object.assign(async () => Response.json(response), {
        preconnect: fetch.preconnect,
      }),
    });
    await expect(
      sdk.paymaster.setDefault({ paymasterId: payer.paymasterId }),
    ).rejects.toThrow();
  },
);

test('does not repeat a selection after an uncertain response', async () => {
  let calls = 0;
  const sdk = new SwigClient({
    apiKey: 'test',
    retryOptions: { maxRetries: 3, retryDelay: 0 },
    fetch: Object.assign(
      async () => {
        calls++;
        throw new TypeError('response lost');
      },
      { preconnect: fetch.preconnect },
    ),
  });
  await expect(
    sdk.paymaster.setDefault({ paymasterId: payer.paymasterId }),
  ).rejects.toThrow();
  expect(calls).toBe(1);
});
