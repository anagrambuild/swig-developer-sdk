import assert from 'node:assert/strict';
import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import { Connection, Keypair } from '@solana/web3.js';
import { SwigClient } from '@swig-wallet/developer-sdk';
import { z } from 'zod';
import bs58 from 'bs58';
import { DemoState } from '../server/state';
import {
  getCommand,
  ownerCommands,
  saveCommand,
  type Command,
} from '../server/commands';
import { TradingDesk } from '../server/desk';
import { DEVNET_GENESIS, tradeInstruction } from '../server/market';

function proof(key: Keypair, message: string): Buffer {
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      Buffer.from(key.secretKey.subarray(0, 32)),
    ]),
    format: 'der',
    type: 'pkcs8',
  });
  return sign(null, Buffer.from(message), privateKey);
}

test('login proof binds owner and nonce, is single-use, expires, and logs out', () => {
  const state = new DemoState(':memory:');
  const alice = Keypair.generate();
  const eve = Keypair.generate();
  const origin = 'http://127.0.0.1:4175';
  const first = state.issueChallenge(alice.publicKey.toBase58(), origin);
  assert.throws(
    () => state.authenticate(first.id, proof(eve, first.message)),
    /invalid/,
  );
  assert.throws(
    () => state.authenticate(first.id, proof(alice, first.message)),
    /already used/,
  );
  const second = state.issueChallenge(alice.publicKey.toBase58(), origin);
  assert.throws(
    () => state.authenticate(second.id, proof(alice, first.message)),
    /invalid/,
  );
  const expired = state.issueChallenge(alice.publicKey.toBase58(), origin);
  state.db
    .prepare('UPDATE challenges SET expires = 0 WHERE id = ?')
    .run(expired.id);
  assert.throws(
    () => state.authenticate(expired.id, proof(alice, expired.message)),
    /expired/,
  );
  const valid = state.issueChallenge(alice.publicKey.toBase58(), origin);
  const session = state.authenticate(valid.id, proof(alice, valid.message));
  assert.equal(state.sessionOwner(session.token), alice.publicKey.toBase58());
  assert.throws(
    () => state.authenticate(valid.id, proof(alice, valid.message)),
    /already used/,
  );
  assert.equal(
    state.db.prepare('SELECT id FROM sessions').get()?.id === session.token,
    false,
  );
  state.logout(session.token);
  assert.equal(state.sessionOwner(session.token), null);
  state.db.close();
});

test('old pending commands remain resumable and cannot cross owners', () => {
  const state = new DemoState(':memory:');
  const pending: Command = {
    id: randomUUID(),
    owner: 'alice',
    agent: 2,
    kind: 'trade',
    status: 'submit',
    transaction: 'same-signed-payload',
    message: 'pending',
    createdAt: 1,
  };
  saveCommand(state, pending);
  for (let i = 0; i < 120; i++)
    saveCommand(state, {
      ...pending,
      id: randomUUID(),
      status: 'confirmed',
      createdAt: i + 2,
    });
  assert.deepEqual(ownerCommands(state, 'alice')[0], pending);
  assert.deepEqual(getCommand(state, 'alice', pending.id), pending);
  assert.equal(getCommand(state, 'eve', pending.id), null);
  assert.deepEqual(ownerCommands(state, 'eve'), []);
  state.db.close();
});

test('uncertain sponsorship retries exactly the durable payload and idempotency key', async () => {
  const requests: string[] = [];
  const client = new SwigClient({
    apiKey: 'test-only',
    network: 'devnet',
    retryOptions: { maxRetries: 0 },
    fetch: async (_url, init) => {
      requests.push(z.string().parse(init?.body));
      throw new Error('connection lost after possible acceptance');
    },
  });
  const rpc = new Connection('http://localhost:8899', {
    fetch: async (_url, init) => {
      const body = z
        .object({
          id: z.union([z.string(), z.number()]),
          method: z.literal('getGenesisHash'),
        })
        .parse(JSON.parse(z.string().parse(init?.body)));
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: DEVNET_GENESIS }),
      );
    },
  });
  const state = new DemoState(':memory:');
  const keys = Array.from({ length: 3 }, () => Keypair.generate());
  const desk = new TradingDesk(
    client,
    rpc,
    Keypair.generate().publicKey,
    state,
    keys,
  );
  const command: Command = {
    id: randomUUID(),
    owner: 'alice',
    agent: 0,
    kind: 'trade',
    status: 'submit',
    transaction: Buffer.from('exact-signed-transaction').toString('base64'),
    message: 'submitting',
    createdAt: Date.now(),
  };
  saveCommand(state, command);
  await assert.rejects(desk.advance(command));
  const saved = getCommand(state, 'alice', command.id);
  assert.deepEqual(saved, command);
  assert.ok(saved);
  await assert.rejects(desk.advance(saved));
  assert.equal(requests.length, 2);
  assert.equal(requests[0], requests[1]);
  assert.ok(requests[0]?.includes(command.id));
  const sent = z
    .object({ base58_encoded_transaction: z.string() })
    .parse(JSON.parse(requests[0] ?? '{}'));
  assert.equal(
    Buffer.from(bs58.decode(sent.base58_encoded_transaction)).toString(
      'base64',
    ),
    command.transaction,
  );
  assert.deepEqual(getCommand(state, 'alice', command.id), command);
  state.db.close();
});

test('trade wire bytes match the Rust Borsh fixture', () => {
  const instruction = tradeInstruction(
    Keypair.generate().publicKey,
    Keypair.generate().publicKey,
    { asset: 3, buy: true, quantity: 2n, limit: 25_000_000n, nonce: 7n },
  );
  assert.equal(
    instruction.data.toString('hex'),
    '020301020000000000000040787d01000000000700000000000000',
  );
  assert.equal(instruction.keys.length, 6);
  assert.equal(instruction.keys[0]?.isSigner, true);
});

test('permission readback accepts either action order and rejects broader or wrong-mint grants', async () => {
  const { Actions } = await import('@swig-wallet/classic');
  const { allowance } = await import('../server/desk');
  const { AGENT_BUDGET, WINDOW } = await import('../server/market');
  const mint = Keypair.generate().publicKey;
  const limits = { mint, recurringAmount: AGENT_BUDGET, window: WINDOW };
  const programFirst = Actions.set()
    .programAll()
    .tokenRecurringLimit(limits)
    .get();
  const tokenFirst = Actions.set()
    .tokenRecurringLimit(limits)
    .programAll()
    .get();
  assert.equal(allowance(programFirst, mint, 0n), AGENT_BUDGET);
  assert.equal(allowance(tokenFirst, mint, 0n), AGENT_BUDGET);
  assert.throws(
    () => allowance(programFirst, Keypair.generate().publicKey, 0n),
    /policy/,
  );
  assert.throws(() => allowance(Actions.set().all().get(), mint, 0n), /policy/);
  assert.throws(
    () =>
      allowance(
        Actions.set()
          .programAll()
          .tokenRecurringLimit({
            ...limits,
            recurringAmount: AGENT_BUDGET + 1n,
          })
          .get(),
        mint,
        0n,
      ),
    /policy/,
  );
  const raw = Buffer.from(programFirst.bytes());
  // Fixed published fixture: ProgramAll header (8), token header (8),
  // mint (32), window (8), recurring amount (8), current amount (8), reset (8).
  raw.writeBigUInt64LE(25_000_000n, 64);
  raw.writeBigUInt64LE(100n, 72);
  const partiallySpent = Actions.from(raw, 2);
  assert.equal(allowance(partiallySpent, mint, 100n + WINDOW), 25_000_000n);
  assert.equal(allowance(partiallySpent, mint, 101n + WINDOW), AGENT_BUDGET);
});
