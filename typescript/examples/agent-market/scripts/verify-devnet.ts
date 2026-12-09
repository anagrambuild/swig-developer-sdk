import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { Keypair, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { z } from 'zod';
import {
  challengeSchema,
  commandSchema,
  configSchema,
  deskSchema,
  loginSchema,
} from '../src/contracts';

// An explicit Devnet test owner exercises the same authenticated HTTP routes as
// Phantom. This harness never reads the presenter's personal wallet or API key.
process.umask(0o077);
const path = '.local/presenter-owner.json';
let owner: Keypair;
try {
  owner = Keypair.fromSecretKey(
    Uint8Array.from(
      z
        .array(z.number().int().min(0).max(255))
        .length(64)
        .parse(JSON.parse(await readFile(path, 'utf8'))),
    ),
  );
} catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
    throw error;
  owner = Keypair.generate();
  await writeFile(path, JSON.stringify(Array.from(owner.secretKey)), {
    flag: 'wx',
    mode: 0o600,
  });
}
const origin = 'http://127.0.0.1:4175';
const cookies = new Map<string, string>();
async function request(path: string, body?: object): Promise<unknown> {
  const response = await fetch(origin + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Origin: origin,
      'Content-Type': 'application/json',
      'X-Swig-Owner': owner.publicKey.toBase58(),
      Cookie: Array.from(cookies, ([name, value]) => `${name}=${value}`).join(
        '; ',
      ),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  for (const cookie of response.headers.getSetCookie()) {
    const [pair] = cookie.split(';');
    if (!pair) continue;
    const at = pair.indexOf('=');
    cookies.set(pair.slice(0, at), pair.slice(at + 1));
  }
  const result: unknown = await response.json();
  if (!response.ok)
    throw new Error(`HTTP ${response.status}: ${JSON.stringify(result)}`);
  return result;
}
function approve(transaction: string): string {
  const tx = VersionedTransaction.deserialize(
    Buffer.from(transaction, 'base64'),
  );
  tx.sign([owner]);
  return Buffer.from(tx.serialize()).toString('base64');
}
const config = configSchema.parse(await request('/api/config'));
assert.equal(config.network, 'devnet');
assert.equal(config.configured, true);
assert.equal(new Set(config.agentPublicKeys).size, 3);
const challenge = challengeSchema.parse(
  await request('/api/auth/challenge', {
    publicKey: owner.publicKey.toBase58(),
  }),
);
const privateKey = createPrivateKey({
  key: Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.from(owner.secretKey.subarray(0, 32)),
  ]),
  format: 'der',
  type: 'pkcs8',
});
const session = loginSchema.parse(
  await request('/api/auth/session', {
    signature: bs58.encode(
      sign(null, Buffer.from(challenge.message), privateKey),
    ),
  }),
);
assert.equal(session.owner, owner.publicKey.toBase58());
console.log(`Authenticated Devnet test owner ${session.owner}.`);
await assert.rejects(request('/api/admin/wallets'), /401/);
const launcher = await readFile('.local/developer.html', 'utf8');
const token = /#login=([a-f0-9]{64})/.exec(launcher)?.[1];
assert.ok(
  token,
  'Start the server to generate its private developer launcher.',
);
await request('/api/admin/session', { token });
async function complete(command: z.infer<typeof commandSchema>) {
  const developer = ['trade', 'probe'].includes(command.kind);
  for (
    let step = 0;
    ['sign', 'submit', 'confirm'].includes(command.status) && step < 60;
    step++
  ) {
    await setTimeout(1500);
    command = commandSchema.parse(
      await request(
        developer ? '/api/admin/commands/advance' : '/api/commands/advance',
        {
          id: command.id,
          ...(developer ? { owner: session.owner } : {}),
          ...(command.status === 'sign'
            ? { signedTransaction: approve(command.transaction) }
            : {}),
        },
      ),
    );
  }
  assert.ok(
    ['confirmed', 'rejected'].includes(command.status),
    'Resume an unresolved transaction; do not prepare another.',
  );
  const { transaction: _privatePayload, ...receipt } = command;
  console.log(JSON.stringify(receipt));
  return receipt;
}
const creation = await complete(
  commandSchema.parse(await request('/api/wallet/create', {})),
);
assert.equal(creation.status, 'confirmed');
const repeated = commandSchema.parse(await request('/api/wallet/create', {}));
assert.equal(
  repeated.id,
  creation.id,
  'Returning users must reuse the exact saved application wallet.',
);
async function action(
  agent: number,
  kind: 'grant' | 'join' | 'trade' | 'probe' | 'revoke',
) {
  const developer = ['trade', 'probe'].includes(kind);
  return complete(
    commandSchema.parse(
      await request(developer ? '/api/admin/trade' : '/api/agents/action', {
        agent,
        kind,
        ...(developer ? { owner: session.owner } : {}),
      }),
    ),
  );
}
let desk = deskSchema.parse(await request('/api/desk'));
for (const agent of desk.agents) {
  if (agent.state === 'inactive')
    assert.equal((await action(agent.id, 'grant')).status, 'confirmed');
}
desk = deskSchema.parse(await request('/api/desk'));
if (desk.wallet?.shares === null)
  assert.equal((await action(0, 'join')).status, 'confirmed');
desk = deskSchema.parse(await request('/api/desk'));
assert.ok(desk.agents.every((agent) => agent.state === 'ready'));
assert.equal(new Set(desk.agents.map((agent) => agent.roleId)).size, 3);
assert.equal(desk.applicationWallet, true);
assert.equal(desk.wallet?.config, creation.config);
const before = desk;
const trades = [];
for (const agent of [0, 1, 2]) {
  const start = deskSchema.parse(await request('/api/desk'));
  const trade = await action(agent, 'trade');
  assert.equal(trade.status, 'confirmed');
  trades.push(trade);
  desk = deskSchema.parse(await request('/api/desk'));
  assert.deepEqual(
    desk.agents
      .filter((role) => role.id !== agent)
      .map((role) => role.remaining),
    start.agents
      .filter((role) => role.id !== agent)
      .map((role) => role.remaining),
    'A trade must not spend another role allowance.',
  );
}
assert.ok(BigInt(desk.market.trades) >= BigInt(before.market.trades) + 3n);
assert.notDeepEqual(desk.market.prices, before.market.prices);
const beforeProbe = desk;
const probe = await action(0, 'probe');
assert.equal(probe.status, 'rejected');
assert.equal(
  probe.limitRejected,
  true,
  'The deployed Swig program must reject the spend limit, after the market CPI succeeds.',
);
assert.equal(
  probe.signature,
  undefined,
  'A simulation is not a submitted transaction.',
);
desk = deskSchema.parse(await request('/api/desk'));
assert.deepEqual(desk.wallet, beforeProbe.wallet);
assert.deepEqual(
  desk.agents.map((role) => role.remaining),
  beforeProbe.agents.map((role) => role.remaining),
);
const evidence: Record<string, unknown> = {
  verifiedAt: new Date().toISOString(),
  network: 'devnet',
  owner: session.owner,
  program: config.programId,
  wallet: desk.wallet,
  roles: desk.agents,
  trades,
  probe,
  creation,
  before,
  after: desk,
};
if (process.argv.includes('--revoke')) {
  const revoked = await action(2, 'revoke');
  assert.equal(revoked.status, 'confirmed');
  const after = deskSchema.parse(await request('/api/desk'));
  assert.equal(after.agents[2]?.state, 'revoked');
  assert.ok(after.agents.slice(0, 2).every((vault) => vault.state === 'ready'));
  await assert.rejects(action(2, 'trade'), /paused|no longer available/);
  evidence.revocation = revoked;
}
await writeFile(
  '.local/devnet-evidence.json',
  JSON.stringify(evidence, null, 2),
  { mode: 0o600 },
);
console.log(
  'Devnet flow verified. Public transaction evidence saved to .local/devnet-evidence.json.',
);
