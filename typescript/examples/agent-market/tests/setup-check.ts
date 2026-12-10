import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtemp,
  readFile,
  chmod,
  stat,
  writeFile,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Keypair } from '@solana/web3.js';
import { DEVNET_GENESIS, MARKET_SIZE, marketAddresses } from '../server/market';
import { readProjectSettings } from '../server/project';

test('setup and startup retain an explicit policy and port despite a stale environment selection', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'swig-workshop-setup-'));
  const program = Keypair.generate().publicKey;
  const mint = marketAddresses(program).mint.toBase58();
  const board = Buffer.alloc(MARKET_SIZE);
  board.write('SWIGMKT1');
  for (let i = 0; i < 10; i++) board.writeBigUInt64LE(10_000_000n, 16 + i * 8);
  const template = {
    id: 'chosen-policy',
    name: 'Workshop',
    description: '',
    initialRole: {
      id: 'manager',
      name: 'Manager',
      keySource: 'WALLET_POLICY_KEY_SOURCE_AT_CREATION',
      permissions: [{ type: 'ManageAuthority' }],
    },
    additionalRoles: [
      {
        id: 'owner',
        name: 'Owner',
        keySource: 'WALLET_POLICY_KEY_SOURCE_AT_CREATION',
        permissions: [{ type: 'All' }],
      },
      ...['Scout', 'Sage', 'Spark'].map((name) => ({
        id: name.toLowerCase(),
        name,
        keySource: 'WALLET_POLICY_KEY_SOURCE_AT_CREATION',
        permissions: [
          { type: 'ProgramAll' },
          {
            type: 'TokenRecurringLimit',
            mint,
            recurringAmount: '250000000',
            window: '216000',
          },
        ],
      })),
    ],
  };
  const env = {
    ...process.env,
    SWIG_API_KEY: 'synthetic-workshop-key',
    SWIG_PROJECT_ID: 'project',
    SWIG_WALLET_TEMPLATE_ID: 'old-policy',
    MARKET_PROGRAM_ID: program.toBase58(),
    SOLANA_RPC_URL: '',
  };
  const run = (script: string, args: string[] = []) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        '--import',
        fileURLToPath(new URL('./setup-fixture.mjs', import.meta.url)),
        fileURLToPath(new URL(script, import.meta.url)),
        ...args,
      ],
      { cwd: directory, env, encoding: 'utf8', timeout: 15_000 },
    );
  try {
    await writeFile(
      join(directory, 'fixture.json'),
      JSON.stringify({
        template,
        genesis: DEVNET_GENESIS,
        accounts: [
          {
            data: ['', 'base64'],
            executable: true,
            owner: 'BPFLoaderUpgradeab1e11111111111111111111111',
            lamports: 1,
            rentEpoch: 0,
          },
          {
            data: [board.toString('base64'), 'base64'],
            executable: false,
            owner: program.toBase58(),
            lamports: 1,
            rentEpoch: 0,
          },
        ],
      }),
    );
    const first = run('../scripts/setup.ts', [
      '--wallet-template-id',
      template.id,
      '--app-origin',
      'http://127.0.0.1:4295',
    ]);
    assert.equal(first.status, 0, first.stderr);
    assert.ok(!first.stdout.includes(env.SWIG_API_KEY));
    const settings = await readProjectSettings(join(directory, '.local'));
    assert.equal(settings?.walletTemplateId, template.id);
    assert.equal(settings?.appOrigin, 'http://127.0.0.1:4295');
    assert.deepEqual(settings?.roleTemplateIds, [
      'manager',
      'owner',
      'scout',
      'sage',
      'spark',
    ]);
    const key = await readFile(join(directory, '.local/agent-0.json'), 'utf8');
    const managerKey = await readFile(
      join(directory, '.local/manager.json'),
      'utf8',
    );
    await chmod(join(directory, '.local/project.json'), 0o644);
    const rerun = run('../scripts/setup.ts');
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.deepEqual(
      await readProjectSettings(join(directory, '.local')),
      settings,
    );
    assert.equal(
      await readFile(join(directory, '.local/agent-0.json'), 'utf8'),
      key,
    );
    assert.equal(
      (await stat(join(directory, '.local/project.json'))).mode & 0o777,
      0o600,
    );
    assert.equal(
      await readFile(join(directory, '.local/manager.json'), 'utf8'),
      managerKey,
    );
    assert.equal(
      (await stat(join(directory, '.local/manager.json'))).mode & 0o777,
      0o600,
    );
    const startup = run('../server.ts');
    assert.match(startup.stderr, /WORKSHOP_STARTUP_VALIDATED/);
    assert.ok(!startup.stderr.includes(env.SWIG_API_KEY));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
