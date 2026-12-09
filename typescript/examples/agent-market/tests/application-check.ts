import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, request } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import {
  Connection,
  Keypair,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { SwigClient, type WalletTemplate } from '@swig-wallet/developer-sdk';
import { z } from 'zod';
import { DemoState } from '../server/state';
import { TradingDesk } from '../server/desk';
import { DeveloperAccess } from '../server/developer';
import { createApp } from '../server/app';
import { getCommand } from '../server/commands';
import { loadWalletPolicy, validateWalletPolicy } from '../server/policy';
import {
  AGENT_BUDGET,
  DEVNET_GENESIS,
  WINDOW,
  marketAddresses,
} from '../server/market';

const owner = Keypair.generate().publicKey.toBase58();
const payer = Keypair.generate().publicKey;
const program = Keypair.generate().publicKey;
const mint = marketAddresses(program).mint.toBase58();
const keys = Array.from({ length: 3 }, () => Keypair.generate());
const template: WalletTemplate = {
  id: 'saved-workshop-policy',
  name: 'Workshop wallet',
  description: '',
  initialRole: {
    id: 'owner-template',
    name: 'Owner',
    keySource: 'atCreation',
    permissions: [{ type: 'all' }],
  },
  additionalRoles: ['Scout', 'Sage', 'Spark'].map((name, i) => ({
    id: `role-${i}`,
    name,
    keySource: 'atCreation',
    permissions: [
      { type: 'programAll' },
      {
        type: 'tokenRecurringLimit',
        mint,
        recurringAmount: String(AGENT_BUDGET),
        window: String(WINDOW),
      },
    ],
  })),
};

function wireTemplate(value: WalletTemplate) {
  const role = (value: WalletTemplate['initialRole']) => ({
    ...value,
    keySource: 'WALLET_POLICY_KEY_SOURCE_AT_CREATION',
    permissions: value.permissions.map((permission) => ({
      ...permission,
      type: permission.type[0]?.toUpperCase() + permission.type.slice(1),
    })),
  });
  return {
    ...value,
    initialRole: role(value.initialRole),
    additionalRoles: value.additionalRoles.map(role),
  };
}

function fixture(
  options: {
    wrongBinding?: boolean;
    failedSponsor?: boolean;
    policy?: WalletTemplate;
  } = {},
) {
  const state = new DemoState(':memory:');
  const freshHash = Keypair.generate().publicKey.toBase58();
  const config = Keypair.generate().publicKey.toBase58();
  const funds = Keypair.generate().publicKey.toBase58();
  const tx = new VersionedTransaction(
    new TransactionMessage({
      payerKey: payer,
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      instructions: [
        SystemProgram.transfer({
          fromPubkey: payer,
          toPubkey: Keypair.generate().publicKey,
          lamports: 1,
        }),
      ],
    }).compileToV0Message(),
  );
  const requests: Array<{ path: string; body: unknown }> = [];
  const client = new SwigClient({
    apiKey: 'test-only',
    network: 'devnet',
    retryOptions: { maxRetries: 0 },
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      const body: unknown = init?.body
        ? JSON.parse(z.string().parse(init.body))
        : null;
      requests.push({ path, body });
      if (path.endsWith('/wallet-templates/saved-workshop-policy'))
        return Response.json({
          walletTemplate: wireTemplate(options.policy ?? template),
        });
      if (path === '/paymaster/balance')
        return Response.json({
          configured: true,
          address: payer.toBase58(),
          balanceLamports: '250000000',
          kind: 'PAYMASTER_KIND_API',
        });
      if (path === '/transaction/wallet/create') {
        const request = z
          .object({
            policyId: z.string(),
            roleAuthorities: z.array(
              z.object({
                roleTemplateId: z.string(),
                authority: z.object({
                  ed25519: z.object({ publicKey: z.string() }),
                }),
              }),
            ),
          })
          .parse(body);
        assert.equal(request.policyId, template.id);
        assert.equal(request.roleAuthorities.length, 4);
        const bindings = request.roleAuthorities.map((binding) =>
          options.wrongBinding && binding.roleTemplateId === 'role-0'
            ? { ...binding, authority: { ed25519: { publicKey: owner } } }
            : binding,
        );
        return Response.json({
          network: 'NETWORK_DEVNET',
          wallet: { swigConfigAddress: config, walletAddress: funds },
          transactions: [
            {
              transaction: Buffer.from(tx.serialize()).toString('base64'),
              kind: 'PREPARED_TRANSACTION_KIND_CREATE_SWIG_WALLET',
              network: 'NETWORK_DEVNET',
            },
          ],
          templateSetup: {
            template: wireTemplate(template),
            authorities: bindings,
          },
        });
      }
      if (options.failedSponsor) throw new Error('Sponsor response lost');
      throw new Error(`Unexpected SDK call ${path}`);
    },
  });
  const rpc = new Connection('http://127.0.0.1:8899', {
    fetch: async (_url, init) => {
      const call = z
        .object({ id: z.union([z.string(), z.number()]), method: z.string() })
        .parse(JSON.parse(z.string().parse(init?.body)));
      const result =
        call.method === 'getGenesisHash'
          ? DEVNET_GENESIS
          : call.method === 'getLatestBlockhash'
            ? {
                context: { slot: 250 },
                value: { blockhash: freshHash, lastValidBlockHeight: 400 },
              }
            : undefined;
      assert.notEqual(result, undefined, `Unexpected RPC ${call.method}`);
      return Response.json({ jsonrpc: '2.0', id: call.id, result });
    },
  });
  const desk = new TradingDesk(
    client,
    rpc,
    program,
    state,
    keys,
    'role-0',
    template.id,
  );
  return { state, desk, requests, config, funds, freshHash };
}

test('application creation binds the exact policy to one owner and three distinct agents; retry never prepares another wallet', async () => {
  const { state, desk, requests, config, freshHash } = fixture({
    failedSponsor: true,
  });
  try {
    desk.pause(owner, 0, true);
    const first = await desk.create(owner);
    assert.equal(
      desk.paused(owner, 0),
      false,
      'Legacy wallet pauses must not disable a newly created application wallet.',
    );
    assert.equal(first.kind, 'create');
    assert.equal(first.status, 'submit');
    assert.equal(first.lastValidBlockHeight, 400);
    assert.equal(
      VersionedTransaction.deserialize(Buffer.from(first.transaction, 'base64'))
        .message.recentBlockhash,
      freshHash,
    );
    assert.equal(state.selectedWallet(owner), null);
    assert.equal(state.appWallet(owner)?.config, config);
    assert.equal(state.appWallet(owner)?.setup.template.id, template.id);
    assert.deepEqual(
      state
        .appWallet(owner)
        ?.setup.authorities.map(
          (binding) => binding.authority.ed25519.publicKey,
        ),
      [owner, ...keys.map((key) => key.publicKey.toBase58())],
    );
    await assert.rejects(desk.advance(first), /Sponsor response lost/);
    desk.pause(owner, 1, true);
    const retry = await desk.create(owner);
    assert.equal(
      desk.paused(owner, 1),
      true,
      'Resuming an existing app wallet must preserve its safety halt.',
    );
    assert.deepEqual(retry, first);
    await assert.rejects(desk.advance(retry), /Sponsor response lost/);
    assert.equal(
      requests.filter(
        (request) => request.path === '/transaction/wallet/create',
      ).length,
      1,
    );
    assert.deepEqual(requests.at(-1), requests.at(-2));
    assert.deepEqual(getCommand(state, owner, first.id), first);
  } finally {
    state.db.close();
  }
});

test('a changed authority binding is rejected before persistence or sponsorship', async () => {
  const { state, desk, requests } = fixture({ wrongBinding: true });
  try {
    await assert.rejects(desk.create(owner), /bindings changed/);
    assert.equal(state.appWallet(owner), null);
    assert.equal(
      state.db.prepare('SELECT count(*) AS count FROM commands').get()?.count,
      0,
    );
    assert.equal(requests.length, 3);
  } finally {
    state.db.close();
  }
});

test('wallet policies reject broader agents, wrong order, missing agents and stored authorities', () => {
  validateWalletPolicy(template, mint);
  assert.throws(
    () =>
      validateWalletPolicy(
        { ...template, additionalRoles: template.additionalRoles.slice(0, 2) },
        mint,
      ),
    /policy/,
  );
  assert.throws(
    () =>
      validateWalletPolicy(
        {
          ...template,
          additionalRoles: [...template.additionalRoles].reverse(),
        },
        mint,
      ),
    /Order/,
  );
  const first = template.additionalRoles[0];
  assert.ok(first);
  assert.throws(
    () =>
      validateWalletPolicy(
        {
          ...template,
          additionalRoles: [
            { ...first, permissions: [{ type: 'all' }] },
            ...template.additionalRoles.slice(1),
          ],
        },
        mint,
      ),
    /No SOL/,
  );
  assert.throws(
    () =>
      validateWalletPolicy(
        {
          ...template,
          initialRole: {
            ...template.initialRole,
            keySource: 'stored',
            authority: { ed25519: { publicKey: owner } },
          },
        },
        mint,
      ),
    /policy/,
  );
});

test('developer access is independent of user sessions and is revoked on logout or restart', () => {
  const developer = new DeveloperAccess();
  assert.throws(
    () => developer.login(randomBytes(32).toString('hex')),
    /launcher/,
  );
  const session = developer.login(developer.launchToken);
  assert.equal(developer.authenticated(session), true);
  assert.equal(new DeveloperAccess().authenticated(session), false);
  developer.logout(session);
  assert.equal(developer.authenticated(session), false);
});

test('the configured origin serves both views, keeps authorization local, and exposes no pause control', async () => {
  const { state, desk, requests } = fixture();
  const developer = new DeveloperAccess();
  const appOrigin = 'http://127.0.0.1:4295';
  const server = createServer(
    createApp(desk, developer, template.name, appOrigin),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const userToken = randomBytes(32).toString('hex');
  state.db
    .prepare('INSERT INTO sessions VALUES (?, ?, ?)')
    .run(
      createHash('sha256').update(userToken).digest('hex'),
      owner,
      Date.now() + 60000,
    );
  const call = (
    path: string,
    body?: unknown,
    cookie = '',
    origin = appOrigin,
    host = new URL(appOrigin).host,
  ) =>
    new Promise<Response>((resolve, reject) => {
      const req = request(
        base + path,
        {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            Host: host,
            Origin: origin,
            'Content-Type': 'application/json',
            Cookie: cookie,
            'X-Swig-Owner': owner,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          res.on('end', () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode,
                headers: Object.fromEntries(
                  Object.entries(res.headers)
                    .filter(
                      (entry): entry is [string, string | string[]] =>
                        entry[1] !== undefined,
                    )
                    .map(([key, value]) => [
                      key,
                      Array.isArray(value) ? value.join(', ') : value,
                    ]),
                ),
              }),
            ),
          );
        },
      );
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  try {
    const challenge = await call('/api/auth/challenge', { publicKey: owner });
    assert.equal(challenge.status, 200);
    assert.match(
      z.object({ message: z.string() }).parse(await challenge.json()).message,
      /URI: http:\/\/127\.0\.0\.1:4295/,
    );
    assert.equal(
      (
        await call(
          '/api/auth/challenge',
          { publicKey: owner },
          '',
          'http://127.0.0.1:4175',
        )
      ).status,
      403,
    );
    assert.equal(
      (await call('/api/config', undefined, '', appOrigin, '127.0.0.1:4175'))
        .status,
      403,
    );
    assert.equal(
      (
        await call(
          '/api/agents/pause',
          { agent: 0, paused: true },
          `swig_session=${userToken}`,
        )
      ).status,
      404,
    );
    assert.equal(desk.paused(owner, 0), false);
    assert.equal((await call('/api/admin/wallets')).status, 401);
    assert.equal(
      (
        await call(
          '/api/admin/trade',
          { owner, agent: 0, kind: 'trade' },
          `swig_session=${userToken}`,
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await call(
          '/api/agents/action',
          { agent: 0, kind: 'trade' },
          `swig_session=${userToken}`,
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await call(
          '/api/admin/session',
          { token: developer.launchToken },
          '',
          'https://unrelated.example',
        )
      ).status,
      403,
    );
    const login = await call('/api/admin/session', {
      token: developer.launchToken,
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    assert.equal(
      (await call('/api/admin/wallets', undefined, cookie)).status,
      200,
    );
    assert.equal(
      (
        await call(
          '/api/admin/trade',
          { owner, agent: 0, kind: 'trade' },
          cookie,
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await call(
          '/api/admin/trade',
          { owner, agent: 0, kind: 'grant' },
          cookie,
        )
      ).status,
      400,
    );
    assert.equal((await call('/api/wallet/create', {}, cookie)).status, 401);
    assert.equal(requests.length, 0);
    await call('/api/admin/logout', {}, cookie);
    assert.equal(
      (await call('/api/admin/wallets', undefined, cookie)).status,
      401,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    state.db.close();
  }
});

test('saved policy selection retains all four IDs and never falls back to another template', async () => {
  const { state, desk, requests } = fixture();
  assert.ok(desk.client);
  const ids = [
    template.initialRole.id,
    ...template.additionalRoles.map((role) => role.id),
  ];
  try {
    const selected = await loadWalletPolicy(
      desk.client,
      template.id,
      mint,
      ids,
    );
    assert.equal(selected.id, template.id);
    assert.deepEqual(
      [
        selected.initialRole.id,
        ...selected.additionalRoles.map((role) => role.id),
      ],
      ids,
    );
    await assert.rejects(
      loadWalletPolicy(desk.client, '', mint),
      /Select the saved workshop policy/,
    );
    await assert.rejects(
      loadWalletPolicy(desk.client, template.id, mint, [
        'another-owner',
        ...ids.slice(1),
      ]),
      /role IDs have changed/,
    );
    await assert.rejects(
      loadWalletPolicy(desk.client, template.id, mint, [
        ...ids.slice(0, 3),
        'another-spark',
      ]),
      /role IDs have changed/,
    );
    assert.ok(
      requests.every((request) =>
        request.path.endsWith(`/wallet-templates/${template.id}`),
      ),
    );
  } finally {
    state.db.close();
  }
  const changed = fixture({
    policy: { ...template, id: 'a-different-policy' },
  });
  assert.ok(changed.desk.client);
  try {
    await assert.rejects(
      loadWalletPolicy(changed.desk.client, template.id, mint),
      /Wallet template response ID mismatch/,
    );
  } finally {
    changed.state.db.close();
  }
});
