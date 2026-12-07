import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import {
  Actions,
  AuthorityType,
  Swig,
  SWIG_PROGRAM_ADDRESS_STRING,
} from '@swig-wallet/classic';
import { getSwigCodec } from '@swig-wallet/coder';
import { SwigClient } from '@swig-wallet/developer-sdk';
import { z } from 'zod';
import { TradingDesk, managingRole } from '../server/desk';
import { DemoState } from '../server/state';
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
      reserved_lamports_or_bump: 0n,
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
    raw.writeBigUInt64LE(amounts[i]!, 64);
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
