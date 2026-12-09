import { mkdir, readFile, open } from 'node:fs/promises';
import { createServer } from 'node:http';

import { Keypair, PublicKey } from '@solana/web3.js';
import { SwigClient } from '@swig-wallet/developer-sdk';
import { join } from 'node:path';

import { z } from 'zod';

import { DemoState } from './server/state';
import { TradingDesk } from './server/desk';
import { connectDevnet } from './server/devnet';
import { createApp } from './server/app';
import { DeveloperAccess } from './server/developer';
import { loadWalletPolicy } from './server/policy';
import { readProjectSettings } from './server/project';
import { marketAddresses } from './server/market';
import { DEVNET_GENESIS } from './server/market';
import { agents } from './src/assets';

const directory = join(process.cwd(), '.local');
await mkdir(directory, { recursive: true, mode: 0o700 });
process.umask(0o077);
const keys = await Promise.all(
  agents.map(async (agent) =>
    Keypair.fromSecretKey(
      Uint8Array.from(
        z
          .array(z.number().int().min(0).max(255))
          .length(64)
          .parse(
            JSON.parse(
              await readFile(join(directory, `agent-${agent.id}.json`), 'utf8'),
            ),
          ),
      ),
    ),
  ),
);
const settings = await readProjectSettings(directory);
if (!settings)
  throw new Error(
    'Run npm run setup with your saved policy before starting the app.',
  );
const origin = settings.appOrigin;
const address = new URL(origin);
const program = new PublicKey(
  process.env.MARKET_PROGRAM_ID || settings.programId,
);
const policyId = settings.policyId;
const walletTemplateId = settings.walletTemplateId;
if (
  process.env.SWIG_WALLET_TEMPLATE_ID &&
  process.env.SWIG_WALLET_TEMPLATE_ID !== walletTemplateId
)
  throw new Error(
    'SWIG_WALLET_TEMPLATE_ID differs from the saved policy. Run setup with the intended policy first.',
  );
const projectId = process.env.SWIG_PROJECT_ID || settings.projectId;
const state = new DemoState(join(directory, projectId + '.sqlite'));
const apiKey = process.env.SWIG_API_KEY;
const swig = apiKey
  ? new SwigClient({
      apiKey,
      network: 'devnet',
      retryOptions: { maxRetries: 0 },
      fetch: (url, options) =>
        fetch(url, {
          ...options,
          redirect: 'error',
          signal: AbortSignal.timeout(20_000),
        }),
    })
  : null;
if (
  swig &&
  (await swig.getProjectSummary({ network: 'devnet' })).organizationId !==
    projectId
) {
  throw new Error(
    'The project API key does not match SWIG_PROJECT_ID. Reconnect the local credential helper.',
  );
}
const connection = connectDevnet();
if ((await connection.getGenesisHash()) !== DEVNET_GENESIS)
  throw new Error('Use a Solana Devnet RPC for this app.');
let policyName = '';
if (swig && walletTemplateId) {
  const policy = await loadWalletPolicy(
    swig,
    walletTemplateId,
    marketAddresses(program).mint.toBase58(),
    settings.roleTemplateIds,
  );
  policyName = policy.name;
}
const desk = new TradingDesk(
  swig,
  connection,
  program,
  state,
  keys,
  policyId,
  walletTemplateId,
  settings.roleTemplateIds,
);
const developer = new DeveloperAccess();
const app = createApp(desk, developer, policyName, origin);
const server = createServer(app);
try {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(address.port || 80), address.hostname, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const launcher = await open(join(directory, 'developer.html'), 'w', 0o600);
  try {
    await launcher.chmod(0o600);
    await launcher.writeFile(
      `<!doctype html><meta name="referrer" content="no-referrer"><title>Swig developer console</title><p>Private developer access for this computer.</p><a href="${origin}/admin#login=${developer.launchToken}">Open developer console</a>`,
    );
  } finally {
    await launcher.close();
  }
  console.log(
    `Swig demo: ${origin}\nSDK configured: ${Boolean(swig)}\nDeveloper console: npm run admin`,
  );
} catch (error) {
  server.close();
  state.db.close();
  throw error;
}
