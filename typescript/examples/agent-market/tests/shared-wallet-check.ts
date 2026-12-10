import bs58 from 'bs58';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  Connection,
  Keypair,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  ComputeBudgetProgram,
} from '@solana/web3.js';
import {
  Actions,
  AuthorityType,
  Swig,
  SWIG_PROGRAM_ADDRESS_STRING,
  getSwigWalletAddress,
} from '@swig-wallet/classic';
import { getSwigCodec } from '@swig-wallet/coder';
import { SwigClient } from '@swig-wallet/developer-sdk';
import { z } from 'zod';
import { TradingDesk, managingRole, allowance } from '../server/desk';
import { DemoState, type AppWallet } from '../server/state';
import {
  saveCommand,
  getCommand,
  agentHistory,
  type Command,
} from '../server/commands';
import {
  AGENT_BUDGET,
  DEVNET_GENESIS,
  MARKET_SIZE,
  WINDOW,
  marketAddresses,
} from '../server/market';

function walletData(
  roles: Array<{ key: PublicKey; id: number; actions: Actions }>,
  reserved = 0n,
) {
  let boundary = 0;
  const encoded = roles.map(({ key, id, actions }) => {
    const header = Buffer.alloc(16);
    boundary += 16 + 32 + actions.bytes().length;
    header.writeUInt16LE(AuthorityType.Ed25519, 0);
    header.writeUInt16LE(32, 2);
    header.writeUInt16LE(actions.count, 4);
    header.writeUInt32LE(id, 8);
    header.writeUInt32LE(boundary, 12);
    return Buffer.concat([
      header,
      key.toBuffer(),
      Buffer.from(actions.bytes()),
    ]);
  });
  return Buffer.from(
    getSwigCodec().encode({
      discriminator: 1,
      bump: 255,
      id: new Uint8Array(32),
      roles: roles.length,
      role_counter: Math.max(...roles.map((role) => role.id)) + 1,
      reserved_lamports_or_bump: reserved,
      roles_buffer: Buffer.concat(encoded),
    }),
  );
}

function rpcFor(handler: (method: string, params: unknown[]) => unknown) {
  return new Connection('http://localhost:8899', {
    fetch: async (_url, init) => {
      const request = z
        .object({
          id: z.union([z.string(), z.number()]),
          method: z.string(),
          params: z.array(z.unknown()).default([]),
        })
        .parse(JSON.parse(z.string().parse(init?.body)));
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          result: handler(request.method, request.params),
        }),
      );
    },
  });
}

function account(data: Buffer, owner = SWIG_PROGRAM_ADDRESS_STRING) {
  return {
    data: [data.toString('base64'), 'base64'],
    executable: false,
    lamports: 1,
    owner,
    rentEpoch: 0,
  };
}

test('selection checks the real managing role, including nonzero IDs, and never creates a wallet', async () => {
  const owner = Keypair.generate().publicKey;
  const other = Keypair.generate().publicKey;
  const config = Keypair.generate().publicKey;
  let data = walletData([
    { key: owner, id: 7, actions: Actions.set().all().get() },
  ]);
  let program = SWIG_PROGRAM_ADDRESS_STRING;
  const methods: string[] = [];
  const rpc = rpcFor((method) => {
    methods.push(method);
    assert.equal(method, 'getAccountInfo');
    return { context: { slot: 12 }, value: account(data, program) };
  });
  const state = new DemoState(':memory:');
  const desk = new TradingDesk(
    null,
    rpc,
    Keypair.generate().publicKey,
    state,
    [],
  );
  assert.equal(
    managingRole(Swig.fromRawAccountData(config, data), owner.toBase58()).id,
    7,
  );
  await assert.rejects(
    desk.select(other.toBase58(), config.toBase58()),
    /cannot manage/,
  );
  assert.equal(state.selectedWallet(other.toBase58()), null);
  data = walletData([
    { key: owner, id: 7, actions: Actions.set().programAll().get() },
  ]);
  await assert.rejects(
    desk.select(owner.toBase58(), config.toBase58()),
    /cannot manage/,
  );
  data = walletData([
    { key: owner, id: 7, actions: Actions.set().all().get() },
  ]);
  program = other.toBase58();
  await assert.rejects(
    desk.select(owner.toBase58(), config.toBase58()),
    /Invalid Swig/,
  );
  program = SWIG_PROGRAM_ADDRESS_STRING;
  const selected = await desk.select(owner.toBase58(), config.toBase58());
  assert.equal(selected.config, config.toBase58());
  assert.deepEqual(methods, Array(4).fill('getAccountInfo'));
  state.db.close();
});

test('all agents share one pending transaction; retries and wallet changes cannot fork it', async () => {
  let sponsorCalls = 0;
  const client = new SwigClient({
    apiKey: 'test-only',
    network: 'devnet',
    retryOptions: { maxRetries: 0 },
    fetch: async () => {
      sponsorCalls++;
      throw new Error('Unexpected sponsor request');
    },
  });
  const rpc = rpcFor((method) => {
    assert.equal(method, 'getGenesisHash');
    return DEVNET_GENESIS;
  });
  const state = new DemoState(':memory:');
  const config = Keypair.generate().publicKey.toBase58();
  const selected = { config, wallet: config };
  state.selectWallet('alice', selected);
  const pending: Command = {
    id: randomUUID(),
    owner: 'alice',
    agent: 0,
    kind: 'trade',
    ...selected,
    status: 'submit',
    transaction: 'exact-original-transaction',
    message: 'pending',
    createdAt: 1,
  };
  saveCommand(state, pending);
  const desk = new TradingDesk(
    client,
    rpc,
    Keypair.generate().publicKey,
    state,
    Array.from({ length: 3 }, () => Keypair.generate()),
  );
  assert.deepEqual(await desk.prepare('alice', 0, 'trade'), pending);
  await assert.rejects(
    desk.prepare('alice', 1, 'trade'),
    /pending transaction/,
  );
  await assert.rejects(
    desk.prepare('alice', 0, 'grant'),
    /pending transaction/,
  );
  await assert.rejects(
    desk.select('alice', Keypair.generate().publicKey.toBase58()),
    /pending wallet action/,
  );
  state.selectWallet('alice', { config: 'another', wallet: 'another' });
  await assert.rejects(desk.advance(pending), /different wallet/);
  state.selectWallet('alice', selected);
  await assert.rejects(
    desk.advance({ ...pending, config: undefined, wallet: undefined }),
    /different wallet/,
  );
  assert.equal(sponsorCalls, 0);
  assert.deepEqual(getCommand(state, 'alice', pending.id), pending);
  state.db.close();
});

test('one bank snapshot returns one portfolio and three distinct on-chain role allowances', async () => {
  const owner = Keypair.generate().publicKey;
  const config = Keypair.generate().publicKey;
  const keys = Array.from({ length: 3 }, () => Keypair.generate());
  const program = Keypair.generate().publicKey;
  const { mint } = marketAddresses(program);
  const amounts = [25_000_000n, 100_000_000n, 250_000_000n];
  const roles = keys.map((key, i) => {
    const raw = Buffer.from(
      Actions.set()
        .programAll()
        .tokenRecurringLimit({
          mint,
          recurringAmount: AGENT_BUDGET,
          window: WINDOW,
        })
        .get()
        .bytes(),
    );
    const amount = amounts[i];
    assert.ok(amount !== undefined);
    raw.writeBigUInt64LE(amount, 64);
    raw.writeBigUInt64LE(100n, 72);
    return { key: key.publicKey, id: i + 9, actions: Actions.from(raw, 2) };
  });
  const data = walletData([
    { key: owner, id: 7, actions: Actions.set().all().get() },
    ...roles,
  ]);
  const market = Buffer.alloc(MARKET_SIZE);
  market.write('SWIGMKT1');
  for (let i = 0; i < 10; i++) {
    market.writeBigUInt64LE(10_000_000n, 16 + i * 8);
    market.writeBigUInt64LE(10_000_000n, 96 + i * 8);
  }
  const position = Buffer.alloc(128);
  position.write('SWIGPOS1');
  config.toBuffer().copy(position, 8);
  position.writeBigUInt64LE(4n, 48);
  let reads = 0;
  const rpc = rpcFor((method, params) => {
    assert.equal(method, 'getMultipleAccounts');
    assert.equal(z.array(z.string()).parse(params[0]).length, 5);
    assert.equal(
      z.object({ minContextSlot: z.number() }).parse(params[1]).minContextSlot,
      99,
    );
    reads++;
    return {
      context: { slot: 100 },
      value: [
        account(market, program.toBase58()),
        null,
        null,
        account(position, program.toBase58()),
        account(data),
      ],
    };
  });
  const state = new DemoState(':memory:');
  state.selectWallet(owner.toBase58(), {
    config: config.toBase58(),
    wallet: config.toBase58(),
  });
  const trade: Command = {
    id: randomUUID(),
    owner: owner.toBase58(),
    agent: 0,
    kind: 'trade',
    wallet: config.toBase58(),
    config: config.toBase58(),
    status: 'confirmed',
    confirmedSlot: 99,
    transaction: '',
    message: 'confirmed',
    createdAt: 1,
  };
  saveCommand(state, trade);
  const desk = new TradingDesk(null, rpc, program, state, keys);
  const snapshot = await desk.snapshot(owner.toBase58());
  assert.equal(reads, 1);
  assert.equal(snapshot.wallet?.shares?.[0], '4');
  assert.equal(snapshot.wallet?.cash, '0');
  assert.deepEqual(
    snapshot.agents.map((agent) => agent.roleId),
    [9, 10, 11],
  );
  assert.deepEqual(
    snapshot.agents.map((agent) => agent.remaining),
    amounts.map(String),
  );
  assert.deepEqual(
    snapshot.agents.map((agent) => agent.trades),
    [1, 0, 0],
  );
  assert.ok(
    snapshot.agents.every(
      (agent) => agent.state === 'ready' && !('cash' in agent),
    ),
  );
  saveCommand(state, { ...trade, id: randomUUID(), kind: 'revoke', agent: 2 });
  assert.equal(
    agentHistory(state, owner.toBase58(), config.toBase58(), 2)
      .previouslyGranted,
    true,
  );
  assert.equal(
    agentHistory(state, owner.toBase58(), 'another-wallet', 2)
      .previouslyGranted,
    false,
  );
  state.db.close();
});

test('restart reconciles two legacy wallets without replacing their signed transactions', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'swig-legacy-pending-'));
  const path = join(directory, 'state.sqlite');
  let state = new DemoState(path);
  const owner = Keypair.generate().publicKey.toBase58();
  const configs = Array.from({ length: 2 }, () =>
    Keypair.generate().publicKey.toBase58(),
  );
  const originals = configs.map((config, agent): Command => {
    state.db
      .prepare('INSERT INTO attempts VALUES (?, ?, ?)')
      .run(
        owner,
        agent,
        JSON.stringify({ swigConfigAddress: config, walletAddress: config }),
      );
    const command: Command = {
      id: randomUUID(),
      owner,
      agent,
      kind: 'trade',
      status: 'submit',
      transaction: Buffer.from(`original-signed-${agent}`).toString('base64'),
      message: 'uncertain',
      createdAt: agent,
    };
    saveCommand(state, command);
    return command;
  });
  state.db.close();
  state = new DemoState(path);
  try {
    const requests: string[] = [];
    const client = new SwigClient({
      apiKey: 'test-only',
      network: 'devnet',
      retryOptions: { maxRetries: 0 },
      fetch: async (_url, init) => {
        requests.push(z.string().parse(init?.body));
        throw new Error('Still uncertain');
      },
    });
    const data = walletData([
      { key: new PublicKey(owner), id: 7, actions: Actions.set().all().get() },
    ]);
    const rpc = rpcFor((method) => {
      if (method === 'getGenesisHash') return DEVNET_GENESIS;
      assert.equal(method, 'getAccountInfo');
      return { context: { slot: 100 }, value: account(data) };
    });
    const desk = new TradingDesk(
      client,
      rpc,
      Keypair.generate().publicKey,
      state,
      Array.from({ length: 3 }, () => Keypair.generate()),
    );
    for (const original of originals) {
      const command = getCommand(state, owner, original.id);
      assert.ok(command?.config);
      assert.equal(command.transaction, original.transaction);
      assert.equal(command.id, original.id);
      await desk.select(owner, command.config);
      await assert.rejects(desk.advance(command), /uncertain/i);
      await assert.rejects(
        desk.prepare(owner, 2, 'trade'),
        /pending transaction/,
      );
      assert.deepEqual(getCommand(state, owner, command.id), command);
    }
    assert.equal(requests.length, 2);
    for (const original of originals)
      assert.ok(requests.some((request) => request.includes(original.id)));
    await assert.rejects(
      desk.select(owner, Keypair.generate().publicKey.toBase58()),
      /pending wallet action/,
    );
  } finally {
    state.db.close();
    rmSync(directory, { recursive: true });
  }
});

test('production builders add the exact agent policy and revoke only its role on a distinct V2 wallet', async () => {
  const owner = Keypair.generate().publicKey;
  const sponsor = Keypair.generate().publicKey;
  const config = Keypair.generate().publicKey;
  const keys = Array.from({ length: 3 }, () => Keypair.generate());
  const agent = keys[1];
  assert.ok(agent);
  const program = Keypair.generate().publicKey;
  const { mint } = marketAddresses(program);
  const manager = { key: owner, id: 7, actions: Actions.set().all().get() };
  let data = walletData([manager], 255n);
  const wallet = await getSwigWalletAddress(
    Swig.fromRawAccountData(config, data),
  );
  assert.equal(
    new Set([owner, sponsor, config, wallet, agent.publicKey].map(String)).size,
    5,
  );
  const state = new DemoState(':memory:');
  state.selectWallet(owner.toBase58(), {
    wallet: wallet.toBase58(),
    config: config.toBase58(),
  });
  const calls: string[] = [];
  const client = new SwigClient({
    apiKey: 'test-only',
    network: 'devnet',
    retryOptions: { maxRetries: 0 },
    fetch: async (url, init) => {
      assert.equal(init?.method, 'GET');
      const path = new URL(String(url)).pathname;
      calls.push(path);
      if (path === '/paymaster/balance')
        return Response.json({
          configured: true,
          address: sponsor.toBase58(),
          balanceLamports: '1000000',
          kind: 'PAYMASTER_KIND_API',
        });
      assert.equal(path, '/wallet/api/role-templates/policy');
      return Response.json({
        roleTemplate: {
          id: 'policy',
          name: 'Practice',
          keySource: 'WALLET_POLICY_KEY_SOURCE_AT_CREATION',
          permissions: [
            { type: 'ProgramAll' },
            {
              type: 'TokenRecurringLimit',
              mint: mint.toBase58(),
              recurringAmount: AGENT_BUDGET.toString(),
              window: WINDOW.toString(),
            },
          ],
        },
      });
    },
  });
  const rpc = rpcFor((method, params) => {
    if (method === 'getGenesisHash') return DEVNET_GENESIS;
    if (method === 'getSlot') return 100;
    if (method === 'getLatestBlockhash')
      return {
        context: { slot: 100 },
        value: {
          blockhash: Keypair.generate().publicKey.toBase58(),
          lastValidBlockHeight: 200,
        },
      };
    assert.equal(method, 'getAccountInfo');
    assert.equal(params[0], config.toBase58());
    return { context: { slot: 100 }, value: account(data) };
  });
  const desk = new TradingDesk(client, rpc, program, state, keys, 'policy');
  const grant = await desk.prepare(owner.toBase58(), 1, 'grant');
  const decode = (command: Command) => {
    assert.equal(command.status, 'sign');
    assert.equal(command.config, config.toBase58());
    assert.equal(command.wallet, wallet.toBase58());
    const tx = VersionedTransaction.deserialize(
      Buffer.from(command.transaction, 'base64'),
    );
    assert.deepEqual(
      tx.message.staticAccountKeys
        .slice(0, tx.message.header.numRequiredSignatures)
        .map(String),
      [sponsor, owner].map(String),
    );
    assert.ok(
      tx.signatures.every((signature) => signature.every((byte) => byte === 0)),
    );
    const message = TransactionMessage.decompile(tx.message);
    assert.equal(message.instructions.length, 2);
    assert.ok(
      message.instructions[0]?.programId.equals(ComputeBudgetProgram.programId),
    );
    const instruction = message.instructions[1];
    assert.ok(instruction);
    assert.ok(
      instruction?.programId.equals(new PublicKey(SWIG_PROGRAM_ADDRESS_STRING)),
    );
    assert.ok(
      instruction.keys.some(
        (key) => key.pubkey.equals(config) && key.isWritable,
      ),
    );
    assert.ok(
      instruction.keys.some((key) => key.pubkey.equals(owner) && key.isSigner),
    );
    return instruction.data;
  };
  const addition = decode(grant);
  assert.equal(addition.readUInt16LE(0), 1); // AddAuthorityV1, never CreateV1 (0).
  assert.equal(addition.readUInt16LE(2), 32);
  assert.equal(addition.readUInt16LE(4), 80);
  assert.equal(addition.readUInt16LE(6), AuthorityType.Ed25519);
  assert.equal(addition[8], 2);
  assert.equal(addition.readUInt32LE(12), 7);
  assert.deepEqual(addition.subarray(16, 48), agent.publicKey.toBuffer());
  const actions = Actions.from(addition.subarray(48, 128), 2);
  assert.equal(allowance(actions, mint, 100n), AGENT_BUDGET);
  assert.equal(actions.canManageAuthority(), false);
  saveCommand(state, { ...grant, status: 'confirmed' });
  data = walletData([manager, { key: agent.publicKey, id: 23, actions }], 255n);
  const revoke = await desk.prepare(owner.toBase58(), 1, 'revoke');
  const removal = decode(revoke);
  assert.equal(
    desk.paused(owner.toBase58(), 1),
    false,
    'Requesting revocation must not pause a still-authorized role.',
  );
  saveCommand(state, { ...revoke, status: 'rejected' });
  assert.equal(
    desk.paused(owner.toBase58(), 1),
    false,
    'Canceled revocations leave existing authority usable.',
  );
  assert.equal(removal.readUInt16LE(0), 2);
  assert.equal(removal.readUInt32LE(8), 7);
  assert.equal(removal.readUInt32LE(12), 23);
  assert.deepEqual(calls, [
    '/paymaster/balance',
    '/wallet/api/role-templates/policy',
    '/paymaster/balance',
  ]);
  state.db.close();
});

test('Owner revokes Manager with its signature; returning wallets never reinstall a revoked Manager or agent', async () => {
  const owner = Keypair.generate(),
    manager = Keypair.generate(),
    sponsor = Keypair.generate();
  const config = Keypair.generate().publicKey,
    program = Keypair.generate().publicKey;
  const keys = Array.from({ length: 3 }, () => Keypair.generate());
  const mint = marketAddresses(program).mint;
  const actions = Actions.set()
    .programAll()
    .tokenRecurringLimit({
      mint,
      recurringAmount: AGENT_BUDGET,
      window: WINDOW,
    })
    .get();
  let roles = [
    {
      key: manager.publicKey,
      id: 0,
      actions: Actions.set().manageAuthority().get(),
    },
    { key: owner.publicKey, id: 7, actions: Actions.set().all().get() },
    ...keys.map((key, i) => ({ key: key.publicKey, id: i + 8, actions })),
  ];
  const market = Buffer.alloc(MARKET_SIZE);
  market.write('SWIGMKT1');
  for (let i = 0; i < 10; i++) {
    market.writeBigUInt64LE(10_000_000n, 16 + i * 8);
    market.writeBigUInt64LE(10_000_000n, 96 + i * 8);
  }
  const rpc = rpcFor((method) => {
    if (method === 'getGenesisHash') return DEVNET_GENESIS;
    if (method === 'getSignatureStatuses')
      return {
        context: { slot: 100 },
        value: [
          {
            slot: 100,
            confirmations: 1,
            err: null,
            confirmationStatus: 'confirmed',
          },
        ],
      };
    if (method === 'getAccountInfo')
      return { context: { slot: 100 }, value: account(walletData(roles)) };
    if (method === 'getMultipleAccounts')
      return {
        context: { slot: 100 },
        value: [
          account(market, program.toBase58()),
          null,
          null,
          null,
          account(walletData(roles)),
        ],
      };
    if (method === 'getLatestBlockhash')
      return {
        context: { slot: 100 },
        value: {
          blockhash: Keypair.generate().publicKey.toBase58(),
          lastValidBlockHeight: 200,
        },
      };
    if (method === 'isBlockhashValid')
      return { context: { slot: 100 }, value: true };
    throw new Error(`Unexpected RPC ${method}`);
  });
  let sponsorships = 0;
  const client = new SwigClient({
    apiKey: 'test-only',
    retryOptions: { maxRetries: 0 },
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === '/paymaster/balance')
        return Response.json({
          configured: true,
          address: sponsor.publicKey.toBase58(),
          balanceLamports: '1000000',
          kind: 'PAYMASTER_KIND_API',
        });
      sponsorships++;
      throw new Error('Sponsorship must require Owner approval');
    },
  });
  const state = new DemoState(':memory:');
  const managerRole: AppWallet['setup']['template']['initialRole'] = {
    id: 'manager',
    name: 'Manager',
    keySource: 'atCreation',
    permissions: [{ type: 'manageAuthority' }],
  };
  const ownerRole: AppWallet['setup']['template']['initialRole'] = {
    id: 'owner',
    name: 'Owner',
    keySource: 'atCreation',
    permissions: [{ type: 'all' }],
  };
  const template: AppWallet['setup']['template'] = {
    id: 'template',
    name: 'Workshop',
    description: '',
    initialRole: managerRole,
    additionalRoles: [
      ownerRole,
      ...['Scout', 'Sage', 'Spark'].map((name) => ({
        id: name,
        name,
        keySource: 'atCreation' as const,
        permissions: [
          { type: 'programAll' as const },
          {
            type: 'tokenRecurringLimit' as const,
            mint: mint.toBase58(),
            recurringAmount: String(AGENT_BUDGET),
            window: String(WINDOW),
          },
        ],
      })),
    ],
  };
  const creationTx = new VersionedTransaction(
    new TransactionMessage({
      payerKey: sponsor.publicKey,
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      instructions: [],
    }).compileToV0Message(),
  );
  creationTx.sign([sponsor]);
  const creationSignature = creationTx.signatures[0];
  assert.ok(creationSignature);
  const command: Command = {
    id: randomUUID(),
    owner: owner.publicKey.toBase58(),
    agent: 0,
    kind: 'create',
    wallet: config.toBase58(),
    config: config.toBase58(),
    status: 'confirmed',
    transaction: Buffer.from(creationTx.serialize()).toString('base64'),
    message: 'Created',
    createdAt: 1,
  };
  state.saveAppWallet({
    owner: command.owner,
    creationId: command.id,
    wallet: config.toBase58(),
    config: config.toBase58(),
    setup: {
      template,
      authorities: [manager, owner, ...keys].map((key, i) => ({
        roleTemplateId: [managerRole, ...template.additionalRoles][i]?.id ?? '',
        authority: { ed25519: { publicKey: key.publicKey.toBase58() } },
      })),
    },
  });
  saveCommand(state, command);
  state.selectWallet(command.owner, {
    wallet: config.toBase58(),
    config: config.toBase58(),
  });
  const desk = new TradingDesk(
    client,
    rpc,
    program,
    state,
    keys,
    'Scout',
    template.id,
    undefined,
    manager,
  );
  try {
    const confirming = {
      ...command,
      status: 'confirm' as const,
      signature: bs58.encode(new Uint8Array(64).fill(1)),
    };
    saveCommand(state, confirming);
    await assert.rejects(desk.advance(confirming), /receipt does not match/);
    assert.equal(
      getCommand(state, command.owner, command.id)?.status,
      'confirm',
    );
    const completeRoles = roles;
    roles = roles.filter((role) => role.id !== 0 && role.id !== 9);
    const validReceipt = {
      ...confirming,
      signature: bs58.encode(creationSignature),
    };
    saveCommand(state, validReceipt);
    assert.equal((await desk.advance(validReceipt)).status, 'confirmed');
    assert.equal((await desk.snapshot(command.owner)).manager?.roleId, null);
    assert.equal(
      (await desk.snapshot(command.owner)).agents[1]?.state,
      'revoked',
    );
    roles = completeRoles; // Separate owner-initiated revocation builder scenario.
    const removal = await desk.prepare(command.owner, 0, 'revoke-manager');
    assert.equal(removal.status, 'sign');
    const tx = VersionedTransaction.deserialize(
      Buffer.from(removal.transaction, 'base64'),
    );
    assert.deepEqual(
      tx.message.staticAccountKeys
        .slice(0, tx.message.header.numRequiredSignatures)
        .map(String),
      [sponsor.publicKey, owner.publicKey].map(String),
    );
    const instruction = TransactionMessage.decompile(tx.message)
      .instructions[1];
    assert.ok(instruction);
    assert.equal(instruction.data.readUInt32LE(8), 7);
    assert.equal(instruction.data.readUInt32LE(12), 0);
    assert.deepEqual(await desk.advance(removal), removal);
    await assert.rejects(
      desk.advance(removal, removal.transaction),
      /Owner signature does not match/,
    );
    assert.equal(sponsorships, 0);
    saveCommand(state, { ...removal, status: 'confirmed' });
    roles = roles.filter((role) => role.id !== 0 && role.id !== 9);
    const returning = await desk.create(command.owner);
    assert.equal(returning.id, command.id);
    await desk.advance(returning);
    const snapshot = await desk.snapshot(command.owner);
    assert.equal(snapshot.manager?.roleId, null);
    assert.deepEqual(
      snapshot.agents.map((agent) => agent.state),
      ['unfunded', 'revoked', 'unfunded'],
    );
    assert.equal(sponsorships, 0);
  } finally {
    state.db.close();
  }
});
