import {
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { expect, test } from 'bun:test';
import {
  paymentScheduleRoleActions,
  SwigClient,
  SwigDeveloperSdkError,
  type CreatePaymentScheduleArgs,
} from '../index.js';

const id = '11111111-1111-4111-8111-111111111111';
const otherId = '22222222-2222-4222-8222-222222222222';
const address = '11111111111111111111111111111111';
const mint = 'So11111111111111111111111111111111111111112';
const destination = 'ComputeBudget111111111111111111111111111111';
const signature = bs58.encode(new Uint8Array(64).fill(1));
const firstDueAt = '2027-01-31T12:00:00Z';
const huge = 18446744073709551615n;
const args: CreatePaymentScheduleArgs = {
  idempotencyKey: 'invoice-1',
  swigConfigAddress: address,
  asset: { kind: 'nativeSol' },
  recipientOwner: address,
  amountBaseUnits: huge,
  cadence: 'monthly',
  firstDueAt,
  spendingWindowSlots: 100n,
};
function schedule() {
  return {
    id,
    terms: {
      network: 'NETWORK_DEVNET',
      swigConfigAddress: address,
      nativeSol: {},
      recipientOwner: address,
      amountBaseUnits: huge.toString(),
      cadence: 'CADENCE_MONTHLY',
      firstDueAt,
      spendingWindowSlots: '100',
    },
    walletAddress: address,
    destinationAddress: address,
    executorPublicKey: address,
    status: 'SCHEDULE_STATUS_PENDING_AUTHORIZATION',
    createdAt: '2026-12-08T12:00:00Z',
  };
}
function response() {
  return {
    schedule: schedule(),
    requiredRoleActions: [
      {
        solRecurringDestinationLimit: {
          recurringAmount: huge.toString(),
          window: '100',
          destination: address,
        },
      },
      { program: { programId: address } },
    ],
  };
}
function fixture(body: unknown) {
  const requests: Request[] = [];
  const client = new SwigClient({
    apiKey: 'secret',
    network: 'devnet',
    baseUrl: 'https://example.test',
    retryOptions: { maxRetries: 1, retryDelay: 0 },
    fetch: Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(new Request(input, init));
        return Response.json(body);
      },
      { preconnect: fetch.preconnect },
    ),
  });
  return { client, requests };
}

test('creates exact uint64 terms and owner-grant actions without authorizing the wallet', async () => {
  const { client, requests } = fixture(response());
  const result = await client.paymentSchedules.create(args);
  expect(result.schedule.terms.amountBaseUnits).toBe(huge);
  expect(result.requiredRoleActions).toEqual([
    {
      type: 'solRecurringDestinationLimit',
      recurringAmount: huge,
      window: 100n,
      destination: address,
    },
    { type: 'program', programId: address },
  ]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(
    'https://example.test/transaction/api/payment-schedules',
  );
  expect(requests[0]?.headers.get('authorization')).toBe('Bearer secret');
  expect(await requests[0]?.json()).toEqual({
    idempotencyKey: 'invoice-1',
    terms: schedule().terms,
  });
});

test.each(['oneTime', 'daily', 'weekly', 'monthly'] as const)(
  'omits the start time for Now and returns the server timestamp (%s)',
  async (cadence) => {
    const recurring = cadence !== 'oneTime';
    const { client, requests } = fixture({
      ...response(),
      schedule: {
        ...schedule(),
        terms: {
          ...schedule().terms,
          cadence: recurring
            ? `CADENCE_${cadence.toUpperCase()}`
            : 'CADENCE_ONE_TIME',
          spendingWindowSlots: recurring ? '100' : undefined,
        },
      },
      requiredRoleActions: recurring
        ? response().requiredRoleActions
        : [
            {
              solDestinationLimit: {
                amount: huge.toString(),
                destination: address,
              },
            },
            { program: { programId: address } },
          ],
    });
    const createArgs: CreatePaymentScheduleArgs = {
      idempotencyKey: args.idempotencyKey,
      swigConfigAddress: address,
      asset: { kind: 'nativeSol' },
      recipientOwner: address,
      amountBaseUnits: huge,
      ...(recurring ? { cadence, spendingWindowSlots: 100n } : { cadence }),
    };
    const created = await client.paymentSchedules.create(createArgs);
    expect(created.schedule.terms.firstDueAt).toBe(firstDueAt);
    const sent = await requests[0]?.json();
    expect(sent.terms).not.toHaveProperty('firstDueAt');
    expect(sent.idempotencyKey).toBe(args.idempotencyKey);
    expect(createArgs).not.toHaveProperty('firstDueAt');
  },
);

test.each([null, 0, false, {}, [], '', 'invalid', '2027-01-31'])(
  'rejects a malformed supplied start time before HTTP (%j)',
  async (firstDueAt) => {
    const { client, requests } = fixture(response());
    await expect(
      client.paymentSchedules.create({
        ...args,
        // @ts-expect-error Runtime validation also protects JavaScript callers.
        firstDueAt,
      }),
    ).rejects.toThrow();
    expect(requests).toHaveLength(0);
  },
);

test.each([undefined, null, '', 'invalid'])(
  'requires a concrete server-resolved timestamp for Now (%s)',
  async (firstDueAt) => {
    const { client, requests } = fixture({
      ...response(),
      schedule: { ...schedule(), terms: { ...schedule().terms, firstDueAt } },
    });
    await expect(
      client.paymentSchedules.create({
        ...args,
        firstDueAt: undefined,
      }),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
  },
);

test('retains explicit start-time matching and other Now response bindings', async () => {
  const differentTime = fixture({
    ...response(),
    schedule: {
      ...schedule(),
      terms: { ...schedule().terms, firstDueAt: '2027-02-01T12:00:00Z' },
    },
  });
  await expect(
    differentTime.client.paymentSchedules.create(args),
  ).rejects.toThrow('Created schedule does not match requested terms');
  const differentRecipient = fixture({
    ...response(),
    schedule: {
      ...schedule(),
      terms: { ...schedule().terms, recipientOwner: mint },
    },
  });
  await expect(
    differentRecipient.client.paymentSchedules.create({
      ...args,
      firstDueAt: undefined,
    }),
  ).rejects.toThrow('Created schedule does not match requested terms');
});

test('rejects an end time that does not follow the server-resolved start', async () => {
  const endAt = '2027-01-01T00:00:00Z';
  const { client } = fixture({
    ...response(),
    schedule: { ...schedule(), terms: { ...schedule().terms, endAt } },
  });
  await expect(
    client.paymentSchedules.create({
      ...args,
      firstDueAt: undefined,
      endAt,
    }),
  ).rejects.toThrow('Invalid schedule terms');
});

test('manual retry keeps Now omitted and accepts the original resolved time after uncertainty', async () => {
  const requests: Request[] = [];
  const resolvedAt = '2020-01-01T00:00:00Z';
  const endAt = '2020-01-02T00:00:00Z';
  const client = new SwigClient({
    apiKey: 'secret',
    network: 'devnet',
    retryOptions: { maxRetries: 3, retryDelay: 0 },
    fetch: Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(new Request(input, init));
        if (requests.length === 1)
          return Response.json({ message: 'Try again' }, { status: 503 });
        return Response.json({
          ...response(),
          schedule: {
            ...schedule(),
            terms: { ...schedule().terms, firstDueAt: resolvedAt, endAt },
          },
        });
      },
      { preconnect: fetch.preconnect },
    ),
  });
  const createArgs = { ...args, firstDueAt: undefined, endAt };
  await expect(
    client.paymentSchedules.create(createArgs),
  ).rejects.toBeInstanceOf(SwigDeveloperSdkError);
  expect(requests).toHaveLength(1);
  const replayed = await client.paymentSchedules.create(createArgs);
  expect(replayed.schedule.terms.firstDueAt).toBe(resolvedAt);
  expect(requests).toHaveLength(2);
  const first = await requests[0]?.json();
  expect(first.terms).not.toHaveProperty('firstDueAt');
  expect(first.idempotencyKey).toBe(args.idempotencyKey);
  expect(await requests[1]?.json()).toEqual(first);
});

test.each(['oneTime', 'monthly'] as const)(
  'rejects a SOL destination that differs from the requested recipient (%s)',
  async (cadence) => {
    const recurring = cadence === 'monthly';
    const { client } = fixture({
      schedule: {
        ...schedule(),
        destinationAddress: mint,
        terms: {
          ...schedule().terms,
          cadence: recurring ? 'CADENCE_MONTHLY' : 'CADENCE_ONE_TIME',
          spendingWindowSlots: recurring ? '100' : undefined,
        },
      },
      requiredRoleActions: [
        recurring
          ? {
              solRecurringDestinationLimit: {
                recurringAmount: huge.toString(),
                window: '100',
                destination: mint,
              },
            }
          : {
              solDestinationLimit: {
                amount: huge.toString(),
                destination: mint,
              },
            },
        { program: { programId: address } },
      ],
    });
    await expect(
      client.paymentSchedules.create({
        ...args,
        ...(recurring
          ? { cadence: 'monthly', spendingWindowSlots: 100n }
          : { cadence: 'oneTime', spendingWindowSlots: undefined }),
      }),
    ).rejects.toThrow('SOL destination does not match the recipient');
  },
);

test.each([TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID])(
  'supports only the matching token transfer program (%s)',
  async (program) => {
    const destination = getAssociatedTokenAddressSync(
      new PublicKey(mint),
      new PublicKey(address),
      true,
      program,
    ).toBase58();
    const body = {
      schedule: {
        ...schedule(),
        destinationAddress: destination,
        terms: {
          ...schedule().terms,
          nativeSol: undefined,
          spendingWindowSlots: undefined,
          token: { mint },
          cadence: 'CADENCE_ONE_TIME',
        },
      },
      requiredRoleActions: [
        {
          tokenDestinationLimit: { mint, amount: huge.toString(), destination },
        },
        { program: { programId: program.toBase58() } },
      ],
    };
    const request = {
      ...args,
      cadence: 'oneTime',
      spendingWindowSlots: undefined,
      asset: { kind: 'token', mint },
    } satisfies CreatePaymentScheduleArgs;
    const { client } = fixture(body);
    const result = await client.paymentSchedules.create(request);
    expect(result.requiredRoleActions).toEqual([
      { type: 'tokenDestinationLimit', mint, amount: huge, destination },
      { type: 'program', programId: program.toBase58() },
    ]);
    const otherProgram = program.equals(TOKEN_PROGRAM_ID)
      ? TOKEN_2022_PROGRAM_ID
      : TOKEN_PROGRAM_ID;
    const mismatched = fixture({
      ...body,
      requiredRoleActions: [
        body.requiredRoleActions[0],
        { program: { programId: otherProgram.toBase58() } },
      ],
    });
    await expect(
      mismatched.client.paymentSchedules.create(request),
    ).rejects.toThrow('token destination');
  },
);

test.each([undefined, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID])(
  'rebuilds the complete grant from a fetched schedule (%s)',
  async (program) => {
    for (const recurring of [false, true]) {
      const recipientOwner = destination;
      const destinationAddress = program
        ? getAssociatedTokenAddressSync(
            new PublicKey(mint),
            new PublicKey(recipientOwner),
            true,
            program,
          ).toBase58()
        : recipientOwner;
      const { client, requests } = fixture({
        schedule: {
          ...schedule(),
          destinationAddress,
          terms: {
            ...schedule().terms,
            recipientOwner,
            nativeSol: program ? undefined : {},
            token: program ? { mint } : undefined,
            cadence: recurring ? 'CADENCE_MONTHLY' : 'CADENCE_ONE_TIME',
            spendingWindowSlots: recurring ? '100' : undefined,
          },
        },
      });
      const fetched = await client.paymentSchedules.get({ scheduleId: id });
      expect(paymentScheduleRoleActions(fetched.schedule)).toEqual([
        program
          ? recurring
            ? {
                type: 'tokenRecurringDestinationLimit',
                mint,
                recurringAmount: huge,
                window: 100n,
                destination: destinationAddress,
              }
            : {
                type: 'tokenDestinationLimit',
                mint,
                amount: huge,
                destination: destinationAddress,
              }
          : recurring
            ? {
                type: 'solRecurringDestinationLimit',
                recurringAmount: huge,
                window: 100n,
                destination: destinationAddress,
              }
            : {
                type: 'solDestinationLimit',
                amount: huge,
                destination: destinationAddress,
              },
        { type: 'program', programId: program?.toBase58() ?? address },
      ]);
      expect(requests).toHaveLength(1);
    }
  },
);

test('permission rebuilding rejects invalid JavaScript values instead of widening a grant', async () => {
  const { client } = fixture({ schedule: schedule() });
  const { schedule: fetched } = await client.paymentSchedules.get({
    scheduleId: id,
  });
  for (const amountBaseUnits of [0n, huge + 1n]) {
    expect(() =>
      paymentScheduleRoleActions({
        ...fetched,
        terms: { ...fetched.terms, amountBaseUnits },
      }),
    ).toThrow();
  }
  expect(() =>
    paymentScheduleRoleActions({ ...fetched, destinationAddress: 'invalid' }),
  ).toThrow();
  expect(() =>
    paymentScheduleRoleActions({
      ...fetched,
      // @ts-expect-error Recurring schedules require a positive window at runtime too.
      terms: {
        ...fetched.terms,
        cadence: 'daily',
        spendingWindowSlots: undefined,
      },
    }),
  ).toThrow('Expected a positive bigint amount');
  expect(() =>
    paymentScheduleRoleActions({
      ...fetched,
      // @ts-expect-error One-time schedules must not accidentally grant recurring spending.
      terms: {
        ...fetched.terms,
        cadence: 'oneTime',
        spendingWindowSlots: 100n,
      },
    }),
  ).toThrow('One-time payments do not have a spending window');
  expect(() =>
    paymentScheduleRoleActions({
      ...fetched,
      // @ts-expect-error JavaScript callers must not select an unknown asset variant.
      terms: { ...fetched.terms, asset: { kind: 'unknown' } },
    }),
  ).toThrow('Unsupported schedule asset');
});

test.each([
  { requiredRoleActions: response().requiredRoleActions.slice(0, 1) },
  {
    requiredRoleActions: [
      response().requiredRoleActions[0],
      { programAll: {} },
    ],
  },
  {
    requiredRoleActions: [
      response().requiredRoleActions[0],
      { program: { programId: mint } },
    ],
  },
  { requiredRoleActions: [{ all: {} }] },
  {
    requiredRoleActions: [
      {
        solRecurringDestinationLimit: {
          recurringAmount: '1',
          window: '100',
          destination: address,
        },
      },
      { program: { programId: address } },
    ],
  },
  {
    requiredRoleActions: [
      {
        solRecurringDestinationLimit: {
          recurringAmount: huge.toString(),
          window: '101',
          destination: address,
        },
      },
      { program: { programId: address } },
    ],
  },
  {
    requiredRoleActions: [
      ...response().requiredRoleActions,
      { manageAuthority: {} },
    ],
  },
  {
    schedule: {
      ...schedule(),
      terms: { ...schedule().terms, recipientOwner: mint },
    },
  },
  {
    schedule: {
      ...schedule(),
      terms: { ...schedule().terms, amountBaseUnits: 9007199254740992 },
    },
  },
  {
    schedule: {
      ...schedule(),
      terms: { ...schedule().terms, token: { mint } },
    },
  },
])(
  'rejects mismatched terms or unsafe permission responses',
  async (override) => {
    const { client } = fixture({ ...response(), ...override });
    await expect(client.paymentSchedules.create(args)).rejects.toThrow();
  },
);

test('rejects invalid JavaScript inputs before making requests', async () => {
  const { client, requests } = fixture(response());
  await expect(
    client.paymentSchedules.create({ ...args, amountBaseUnits: 0n }),
  ).rejects.toThrow();
  await expect(
    client.paymentSchedules.create({ ...args, amountBaseUnits: huge + 1n }),
  ).rejects.toThrow();
  await expect(
    client.paymentSchedules.create({ ...args, spendingWindowSlots: 0n }),
  ).rejects.toThrow();
  await expect(
    client.paymentSchedules.create({ ...args, endAt: firstDueAt }),
  ).rejects.toThrow();
  await expect(
    client.paymentSchedules.create({ ...args, idempotencyKey: '' }),
  ).rejects.toThrow();
  await expect(
    client.paymentSchedules.get({ scheduleId: '../../summary' }),
  ).rejects.toThrow();
  await expect(
    client.paymentSchedules.list({
      filters: [{ status: 'active' }, { status: 'paused' }],
    }),
  ).rejects.toThrow();
  await expect(client.paymentSchedules.list({ limit: 101 })).rejects.toThrow();
  expect(requests).toHaveLength(0);
});

test('activates the exact role binding and reads upcoming dates', async () => {
  const { client, requests } = fixture({
    schedule: { ...schedule(), roleId: 7, status: 'SCHEDULE_STATUS_ACTIVE' },
    upcomingDueDates: [firstDueAt],
  });
  expect(
    (
      await client.paymentSchedules.activate({
        scheduleId: id,
        roleId: 7,
        grantTransactionSignature: signature,
      })
    ).roleId,
  ).toBe(7);
  expect(await requests[0]?.json()).toEqual({
    scheduleId: id,
    roleId: 7,
    grantTransactionSignature: signature,
  });
  expect(requests[0]?.url).toEndWith(`/${id}/activate`);
  expect(
    (await client.paymentSchedules.get({ scheduleId: id, upcomingLimit: 1 }))
      .upcomingDueDates,
  ).toEqual([firstDueAt]);
  expect(requests[1]?.url).toEndWith(`/${id}?upcomingLimit=1`);
  await expect(
    client.paymentSchedules.activate({
      scheduleId: id,
      roleId: 8,
      grantTransactionSignature: signature,
    }),
  ).rejects.toThrow('role ID mismatch');
});

test('cancellation exposes the in-flight payment without marking it canceled', async () => {
  const { client, requests } = fixture({
    schedule: {
      ...schedule(),
      status: 'SCHEDULE_STATUS_CANCELED',
      cancellationReason: 'CANCELLATION_REASON_REQUESTED',
    },
    inFlightPaymentId: otherId,
  });
  expect(
    (await client.paymentSchedules.cancel({ scheduleId: id }))
      .inFlightPaymentId,
  ).toBe(otherId);
  expect(requests[0]?.url).toEndWith(`/${id}/cancel`);
});

test('resume uses its explicit endpoint', async () => {
  const { client, requests } = fixture({
    schedule: { ...schedule(), status: 'SCHEDULE_STATUS_ACTIVE' },
  });
  expect(
    (await client.paymentSchedules.resume({ scheduleId: id })).status,
  ).toBe('active');
  expect(requests[0]?.url).toEndWith(`/${id}/resume`);
});

test('rejects a response belonging to a different schedule', async () => {
  const { client } = fixture({ schedule: { ...schedule(), id: otherId } });
  await expect(client.paymentSchedules.get({ scheduleId: id })).rejects.toThrow(
    'ID mismatch',
  );
  await expect(
    client.paymentSchedules.cancel({ scheduleId: id }),
  ).rejects.toThrow('ID mismatch');
  await expect(
    client.paymentSchedules.resume({ scheduleId: id }),
  ).rejects.toThrow('ID mismatch');
});

test('lists schedules with network, status, and a limit', async () => {
  const { client, requests } = fixture({
    schedules: [schedule()],
  });
  const result = await client.paymentSchedules.list({
    filters: [{ status: 'pendingAuthorization' }],
    limit: 1,
  });
  expect(result.schedules).toHaveLength(1);
  expect(await requests[0]?.json()).toEqual({
    network: 'NETWORK_DEVNET',
    filters: [{ status: 'SCHEDULE_STATUS_PENDING_AUTHORIZATION' }],
    limit: 1,
  });
  await expect(
    client.paymentSchedules.list({ network: 'mainnet' }),
  ).rejects.toThrow('filters');
});

test('history preserves signature, exact slot, and payment status', async () => {
  const { client, requests } = fixture({
    payments: [
      {
        id: otherId,
        scheduleId: id,
        dueAt: firstDueAt,
        status: 'PAYMENT_STATUS_PAID',
        transactionSignature: signature,
        finalizedSlot: huge.toString(),
        feePayerAddress: address,
      },
    ],
  });
  const result = await client.paymentSchedules.payments({
    filters: [{ scheduleId: id }, { status: 'paid' }],
  });
  expect(result.payments[0]?.finalizedSlot).toBe(huge);
  expect(result.payments[0]?.transactionSignature).toBe(signature);
  expect(requests[0]?.url).toEndWith(
    '/transaction/api/scheduled-payments/list',
  );
  expect(await requests[0]?.json()).toEqual({
    network: 'NETWORK_DEVNET',
    filters: [{ scheduleId: id }, { status: 'PAYMENT_STATUS_PAID' }],
  });
  await expect(
    client.paymentSchedules.payments({ filters: [{ scheduleId: otherId }] }),
  ).rejects.toThrow('filters');
});

test('scopes schedule lists to one wallet and rejects another wallet in the response', async () => {
  const { client, requests } = fixture({ schedules: [schedule()] });
  const result = await client.paymentSchedules.list({
    filters: [
      { swigConfigAddress: address },
      { status: 'pendingAuthorization' },
    ],
  });
  expect(result.schedules[0]?.terms.swigConfigAddress).toBe(address);
  expect(await requests[0]?.json()).toEqual({
    network: 'NETWORK_DEVNET',
    filters: [
      { swigConfigAddress: address },
      { status: 'SCHEDULE_STATUS_PENDING_AUTHORIZATION' },
    ],
  });
  await expect(
    client.paymentSchedules.list({ filters: [{ swigConfigAddress: mint }] }),
  ).rejects.toThrow('Schedule list does not match requested filters');
});

test('combines wallet, schedule, and status filters for payment history', async () => {
  const { client, requests } = fixture({ payments: [] });
  expect(
    await client.paymentSchedules.payments({
      filters: [
        { swigConfigAddress: address },
        { scheduleId: id },
        { status: 'paid' },
      ],
    }),
  ).toEqual({ payments: [] });
  expect(await requests[0]?.json()).toEqual({
    network: 'NETWORK_DEVNET',
    filters: [
      { swigConfigAddress: address },
      { scheduleId: id },
      { status: 'PAYMENT_STATUS_PAID' },
    ],
  });
});

test('rejects invalid and duplicate wallet scopes before HTTP', async () => {
  const { client, requests } = fixture({});
  for (const swigConfigAddress of ['', 'invalid', `${address} `]) {
    await expect(
      client.paymentSchedules.list({
        filters: [{ swigConfigAddress }],
      }),
    ).rejects.toThrow();
    await expect(
      client.paymentSchedules.payments({
        filters: [{ swigConfigAddress }],
      }),
    ).rejects.toThrow();
    await expect(
      client.paymentSchedules.summary({ swigConfigAddress }),
    ).rejects.toThrow();
  }
  await expect(
    client.paymentSchedules.list({
      filters: [{ swigConfigAddress: address }, { swigConfigAddress: mint }],
    }),
  ).rejects.toThrow('Invalid or duplicate schedule filter');
  await expect(
    client.paymentSchedules.payments({
      filters: [{ swigConfigAddress: address }, { swigConfigAddress: mint }],
    }),
  ).rejects.toThrow('Invalid or duplicate payment filter');
  await expect(
    client.paymentSchedules.list({
      // @ts-expect-error Each filter selects exactly one variant, including for JavaScript callers.
      filters: [{ swigConfigAddress: address, status: 'active' }],
    }),
  ).rejects.toThrow('Invalid or duplicate schedule filter');
  await expect(
    client.paymentSchedules.payments({
      // @ts-expect-error Each filter selects exactly one variant, including for JavaScript callers.
      filters: [{ swigConfigAddress: address, scheduleId: id }],
    }),
  ).rejects.toThrow('Invalid or duplicate payment filter');
  expect(requests).toHaveLength(0);
});

test('scopes summary to a wallet without changing the network query', async () => {
  const { client, requests } = fixture({
    activeSchedules: '2',
    asOf: firstDueAt,
  });
  const result = await client.paymentSchedules.summary({
    network: 'mainnet',
    swigConfigAddress: address,
  });
  expect(result.activeSchedules).toBe(2n);
  expect(requests[0]?.url).toBe(
    `https://example.test/transaction/api/payment-schedules/summary?network=NETWORK_MAINNET&swigConfigAddress=${address}`,
  );
});

test('summary preserves large counts and protobuf omitted zeros', async () => {
  const { client, requests } = fixture({
    activeSchedules: huge.toString(),
    asOf: firstDueAt,
  });
  expect(await client.paymentSchedules.summary()).toEqual({
    activeSchedules: huge,
    pendingDuePayments: 0n,
    paidPayments: 0n,
    failedPayments: 0n,
    asOf: firstDueAt,
  });
  expect(requests[0]?.url).toEndWith(
    '/transaction/api/payment-schedules/summary?network=NETWORK_DEVNET',
  );
});

test('rejects unknown states and invalid summary integers', async () => {
  const unknown = fixture({
    schedule: { ...schedule(), status: 'FUTURE_STATUS' },
  });
  await expect(
    unknown.client.paymentSchedules.get({ scheduleId: id }),
  ).rejects.toThrow();
  const numeric = fixture({
    activeSchedules: 9007199254740992,
    asOf: firstDueAt,
  });
  await expect(numeric.client.paymentSchedules.summary()).rejects.toThrow();
});

test('does not repeat uncertain mutations, and retains structured HTTP errors', async () => {
  let calls = 0;
  const client = new SwigClient({
    apiKey: 'secret',
    network: 'devnet',
    retryOptions: { maxRetries: 3, retryDelay: 0 },
    fetch: Object.assign(
      async () => {
        calls++;
        return Response.json(
          { code: 'UNAVAILABLE', message: 'Try reading the schedule' },
          { status: 503 },
        );
      },
      { preconnect: fetch.preconnect },
    ),
  });
  await expect(client.paymentSchedules.create(args)).rejects.toBeInstanceOf(
    SwigDeveloperSdkError,
  );
  await expect(
    client.paymentSchedules.activate({
      scheduleId: id,
      roleId: 7,
      grantTransactionSignature: signature,
    }),
  ).rejects.toThrow();
  await expect(
    client.paymentSchedules.cancel({ scheduleId: id }),
  ).rejects.toThrow();
  await expect(
    client.paymentSchedules.resume({ scheduleId: id }),
  ).rejects.toThrow();
  expect(calls).toBe(4);
});
