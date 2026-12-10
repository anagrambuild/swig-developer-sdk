import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, request } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import {
  Connection,
  PublicKey,
  Keypair,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  SwigClient,
  type WalletTemplate,
  type RoleTemplate,
} from '@swig-wallet/developer-sdk';
import { z } from 'zod';
import {
  Actions,
  createEd25519AuthorityInfo,
  getCreateSwigInstruction,
} from '@swig-wallet/classic';
import {
  getCreateV1InstructionDataCodec,
  SwigInstructionDiscriminator,
} from '@swig-wallet/coder';
import { verifyEd25519 } from '../server/security';
import { DemoState } from '../server/state';
import { TradingDesk, allowance } from '../server/desk';
import { createApp } from '../server/app';
import { getCommand, saveCommand } from '../server/commands';
import { loadWalletPolicy, validateWalletPolicy } from '../server/policy';
import {
  AGENT_BUDGET,
  DEVNET_GENESIS,
  WINDOW,
  marketAddresses,
} from '../server/market';

const owner = Keypair.generate().publicKey.toBase58();
const manager = Keypair.generate();
const payer = Keypair.generate().publicKey;
const program = Keypair.generate().publicKey;
const mint = marketAddresses(program).mint.toBase58();
const keys = Array.from({ length: 3 }, () => Keypair.generate());
const template: WalletTemplate = {
  id: 'saved-workshop-policy',
  name: 'Workshop wallet',
  description: '',
  initialRole: {
    id: 'manager-template',
    name: 'Manager',
    keySource: 'atCreation',
    permissions: [{ type: 'manageAuthority' }],
  },
  additionalRoles: [
    {
      id: 'owner-template',
      name: 'Owner',
      keySource: 'atCreation',
      permissions: [{ type: 'all' }],
    },
    ...['Scout', 'Sage', 'Spark'].map(
      (name, i): RoleTemplate => ({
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
      }),
    ),
  ],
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

async function fixture(
  options: {
    wrongBinding?: boolean;
    failedSponsor?: boolean;
    policy?: WalletTemplate;
    creationAuthority?: Keypair;
    creationActions?: Actions;
    signedPreparation?: boolean;
    finalizedHeight?: number;
    walletExists?: boolean;
  } = {},
) {
  const state = new DemoState(':memory:');
  const freshHash = Keypair.generate().publicKey.toBase58();
  const creation = await getCreateSwigInstruction({
    payer,
    id: randomBytes(32),
    authorityInfo: createEd25519AuthorityInfo(
      (options.creationAuthority ?? manager).publicKey,
    ),
    actions: options.creationActions ?? Actions.set().manageAuthority().get(),
  });
  const config = creation.keys[0]?.pubkey.toBase58();
  const funds = creation.keys[2]?.pubkey.toBase58();
  assert.ok(config && funds);
  const tx = new VersionedTransaction(
    new TransactionMessage({
      payerKey: payer,
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      instructions: [creation],
    }).compileToV0Message(),
  );
  if (options.signedPreparation) tx.signatures[0] = new Uint8Array(64).fill(1);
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
        assert.equal(request.roleAuthorities.length, 5);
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
        call.method === 'getBlockHeight'
          ? (options.finalizedHeight ?? 350)
          : call.method === 'isBlockhashValid'
            ? { context: { slot: 500 }, value: false }
            : call.method === 'getAccountInfo'
              ? {
                  context: { slot: 500 },
                  value: options.walletExists
                    ? {
                        data: ['', 'base64'],
                        executable: false,
                        lamports: 1,
                        owner: payer.toBase58(),
                        rentEpoch: 0,
                      }
                    : null,
                }
              : call.method === 'getGenesisHash'
                ? DEVNET_GENESIS
                : call.method === 'getLatestBlockhash'
                  ? {
                      context: { slot: 250 },
                      value: {
                        blockhash: freshHash,
                        lastValidBlockHeight: 400,
                      },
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
    undefined,
    manager,
  );
  return { state, desk, requests, config, funds, freshHash };
}

test('application creation binds the exact policy to Manager, Owner and three distinct agents; retry never prepares another wallet', async () => {
  const { state, desk, requests, config, freshHash } = await fixture({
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
    const built = VersionedTransaction.deserialize(
      Buffer.from(first.transaction, 'base64'),
    );
    assert.deepEqual(
      built.message.staticAccountKeys
        .slice(0, built.message.header.numRequiredSignatures)
        .map(String),
      [payer.toBase58(), manager.publicKey.toBase58()],
    );
    const managerSignature = built.signatures[1];
    assert.ok(managerSignature);
    assert.equal(
      verifyEd25519(
        manager.publicKey.toBase58(),
        built.message.serialize(),
        managerSignature,
      ),
      true,
    );
    assert.ok(built.serialize().length <= 1232);
    const instructions = TransactionMessage.decompile(
      built.message,
    ).instructions.slice(1);
    assert.equal(instructions.length, 5);
    const creationInstruction = instructions[0];
    assert.ok(creationInstruction);
    const initial = getCreateV1InstructionDataCodec().decoder.decode(
      creationInstruction.data,
    );
    assert.equal(initial.authorityType, 1);
    assert.equal(initial.authorityDataLen, 32);
    assert.deepEqual(
      instructions[0]?.data.subarray(40, 72),
      manager.publicKey.toBuffer(),
    );
    assert.deepEqual(
      instructions[0]?.data.subarray(72),
      Buffer.from(Actions.set().manageAuthority().get().bytes()),
    );
    for (const [index, instruction] of instructions.slice(1).entries()) {
      assert.equal(
        instruction.data.readUInt32LE(12),
        0,
        'Manager role 0 installs each role',
      );
      assert.equal(instruction.data.readUInt16LE(2), 32);
      const target =
        index === 0 ? owner : keys[index - 1]?.publicKey.toBase58();
      assert.ok(target);
      assert.equal(
        new PublicKey(instruction.data.subarray(16, 48)).toBase58(),
        target,
      );
      const actions = Actions.from(
        instruction.data.subarray(48, 48 + instruction.data.readUInt16LE(4)),
        instruction.data[8] ?? 0,
      );
      if (index === 0) {
        assert.equal(actions.isRoot(), true);
        assert.equal(actions.count, 1);
      } else {
        assert.equal(allowance(actions, new PublicKey(mint), 0n), AGENT_BUDGET);
        assert.equal(actions.canManageAuthority(), false);
      }
    }
    assert.equal(
      instructions[1]?.data.readUInt16LE(0),
      SwigInstructionDiscriminator.AddAuthorityV1,
    );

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
      [
        manager.publicKey.toBase58(),
        owner,
        ...keys.map((key) => key.publicKey.toBase58()),
      ],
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
  const { state, desk, requests } = await fixture({ wrongBinding: true });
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
    /policy/,
  );
  const first = template.additionalRoles[1];
  const ownerRole = template.additionalRoles[0];
  assert.ok(first && ownerRole);
  assert.throws(
    () =>
      validateWalletPolicy(
        {
          ...template,
          additionalRoles: [
            ownerRole,
            { ...first, permissions: [{ type: 'all' }] },
            ...template.additionalRoles.slice(2),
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

test('the configured origin serves both views, opens admin without login, and exposes no pause control', async () => {
  const { state, desk, requests } = await fixture();
  const appOrigin = 'http://127.0.0.1:4295';
  const server = createServer(createApp(desk, template.name, appOrigin));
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
    const connection = await call('/api/connection', { publicKey: owner });
    assert.equal(connection.status, 200);
    assert.deepEqual(await connection.json(), { owner });
    assert.equal(
      (
        await call(
          '/api/connection',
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
    const wallets = await call('/api/admin/wallets');
    assert.equal(wallets.status, 200);
    assert.deepEqual(await wallets.json(), { wallets: [] });
    assert.equal(
      (await call('/api/admin/trade', { owner, agent: 0, kind: 'trade' }))
        .status,
      404,
    );
    assert.equal(
      (await call('/api/admin/trade', { owner, agent: 0, kind: 'grant' }))
        .status,
      400,
    );
    assert.equal((await call('/api/admin/session', {})).status, 404);
    assert.equal((await call('/api/admin/logout', {})).status, 404);
    assert.equal((await call('/api/wallet/create', {})).status, 401);
    assert.equal(requests.length, 0);

    const created = await desk.create(owner);
    saveCommand(state, { ...created, status: 'confirmed' });
    assert.ok(created.wallet && created.config);
    state.selectWallet(owner, {
      wallet: created.wallet,
      config: created.config,
    });
    desk.prepare = async (selectedOwner, agent, kind) => {
      assert.equal(selectedOwner, owner);
      assert.equal(agent, 0);
      assert.equal(kind, 'trade');
      return { ...created, kind: 'trade', status: 'submit' };
    };
    desk.advance = async (command) => ({ ...command, status: 'confirmed' });
    const listed = await call('/api/admin/wallets');
    assert.deepEqual(await listed.json(), {
      wallets: [{ owner, wallet: created.wallet, config: created.config }],
    });
    const trade = await call('/api/admin/trade', {
      owner,
      agent: 0,
      kind: 'trade',
    });
    assert.equal(trade.status, 200);
    assert.equal(
      z.object({ status: z.string() }).parse(await trade.json()).status,
      'confirmed',
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    state.db.close();
  }
});

test('saved policy selection retains all five IDs and never falls back to another template', async () => {
  const { state, desk, requests } = await fixture();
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
  const changed = await fixture({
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

test('creation rejects a substituted manager, broader initial permissions, or signed preparation before persistence', async () => {
  for (const options of [
    { creationAuthority: Keypair.generate() },
    { creationActions: Actions.set().all().get() },
    { signedPreparation: true },
  ]) {
    const { desk, state } = await fixture(options);
    try {
      await assert.rejects(
        desk.create(owner),
        /Manager policy|must be unsigned/,
      );
      assert.equal(state.appWallet(owner), null);
      assert.equal(
        state.db.prepare('SELECT count(*) AS count FROM commands').get()?.count,
        0,
      );
    } finally {
      state.db.close();
    }
  }
});

test('only an unsigned Owner-first plan is replaced; submitted setup keeps its exact receipt', async () => {
  const { state, desk, requests } = await fixture();
  try {
    const prepared = await desk.create(owner);
    const application = state.appWallet(owner);
    assert.ok(application);
    const ownerRole = application.setup.template.additionalRoles[0];
    assert.ok(ownerRole);
    const tx = VersionedTransaction.deserialize(
      Buffer.from(prepared.transaction, 'base64'),
    );
    tx.signatures = tx.signatures.map(() => new Uint8Array(64));
    const legacy = {
      ...prepared,
      status: 'sign' as const,
      transaction: Buffer.from(tx.serialize()).toString('base64'),
    };
    state.saveAppWallet({
      ...application,
      setup: {
        template: {
          ...application.setup.template,
          initialRole: ownerRole,
          additionalRoles: application.setup.template.additionalRoles.slice(1),
        },
        authorities: application.setup.authorities.filter(
          (binding) =>
            binding.roleTemplateId !==
            application.setup.template.initialRole.id,
        ),
      },
    });
    saveCommand(state, legacy);
    const replacement = await desk.create(owner);
    assert.notEqual(replacement.id, legacy.id);
    assert.equal(getCommand(state, owner, legacy.id)?.status, 'rejected');
    assert.equal(replacement.status, 'submit');
    assert.deepEqual(await desk.create(owner), replacement);
    assert.equal(
      requests.filter(
        (request) => request.path === '/transaction/wallet/create',
      ).length,
      2,
    );
  } finally {
    state.db.close();
  }
});

test('expired creation retries require finalized expiry and absence; a landed wallet is never replaced', async () => {
  for (const walletExists of [false, true]) {
    const { state, desk, requests } = await fixture({
      finalizedHeight: 401,
      walletExists,
    });
    try {
      const first = await desk.create(owner);
      if (walletExists) {
        await assert.rejects(desk.create(owner), /original wallet exists/);
        assert.equal(getCommand(state, owner, first.id)?.status, 'submit');
        assert.equal(
          requests.filter((r) => r.path === '/transaction/wallet/create')
            .length,
          1,
        );
      } else {
        const retry = await desk.create(owner);
        assert.notEqual(retry.id, first.id);
        assert.equal(getCommand(state, owner, first.id)?.status, 'rejected');
        assert.equal(retry.status, 'submit');
      }
    } finally {
      state.db.close();
    }
  }
});
