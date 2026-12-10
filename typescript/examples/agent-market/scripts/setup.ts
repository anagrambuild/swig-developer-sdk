import { Keypair } from '@solana/web3.js';
import { mkdir, readFile, writeFile, open, chmod } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { agents } from '../src/assets';
import { SwigClient } from '@swig-wallet/developer-sdk';
import {
  marketAddresses,
  DEVNET_GENESIS,
  decodeMarket,
} from '../server/market';
import { loadWalletPolicy } from '../server/policy';
import {
  appOriginSchema,
  defaultAppOrigin,
  readProjectSettings,
} from '../server/project';
import { connectDevnet } from '../server/devnet';
import { PublicKey } from '@solana/web3.js';
import deployment from '../deployment.json';

const { values } = parseArgs({
  options: {
    'wallet-template-id': { type: 'string' },
    'app-origin': { type: 'string' },
  },
});
const saved = await readProjectSettings('.local');
const selectedId =
  values['wallet-template-id'] ??
  saved?.walletTemplateId ??
  process.env.SWIG_WALLET_TEMPLATE_ID;
if (!selectedId?.trim())
  throw new Error(
    'Pass your saved wallet policy: npm run setup -- --wallet-template-id <id> --app-origin http://127.0.0.1:4175',
  );
const appOrigin = appOriginSchema.parse(
  values['app-origin'] ?? saved?.appOrigin ?? defaultAppOrigin,
);

process.umask(0o077);
await mkdir('.local', { recursive: true, mode: 0o700 });
await chmod('.local', 0o700);
for (const agent of [
  { name: 'Manager', file: 'manager' },
  ...agents.map((agent) => ({ name: agent.name, file: `agent-${agent.id}` })),
]) {
  const path = `.local/${agent.file}.json`;
  let key: Keypair;
  try {
    key = Keypair.fromSecretKey(
      Uint8Array.from(JSON.parse(await readFile(path, 'utf8'))),
    );
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
    key = Keypair.generate();
    await writeFile(path, JSON.stringify(Array.from(key.secretKey)), {
      flag: 'wx',
      mode: 0o600,
    });
  }
  await chmod(path, 0o600);
  console.log(`${agent.name}: ${key.publicKey.toBase58()}`);
}
if (process.env.SWIG_API_KEY) {
  const client = new SwigClient({
    apiKey: process.env.SWIG_API_KEY,
    network: 'devnet',
  });
  const project = await client.getProjectSummary({ network: 'devnet' });
  if (saved && saved.projectId !== project.organizationId)
    throw new Error(
      'This directory belongs to a different project. Use a separate app directory for the connected project.',
    );
  const programId = process.env.MARKET_PROGRAM_ID || deployment.programId;
  const program = new PublicKey(programId);
  const rpc = connectDevnet();
  if ((await rpc.getGenesisHash()) !== DEVNET_GENESIS)
    throw new Error('This workshop requires Solana Devnet.');
  const location = marketAddresses(program);
  const [executable, board] = await rpc.getMultipleAccountsInfo([
    program,
    location.market,
  ]);
  if (
    !executable?.executable ||
    !executable.owner.equals(
      new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'),
    ) ||
    !board?.owner.equals(program)
  )
    throw new Error(
      'The workshop market has not been deployed and initialized. Ask the facilitator to finish market setup.',
    );
  decodeMarket(board.data);
  const mint = location.mint.toBase58();
  const existing = await loadWalletPolicy(
    client,
    selectedId,
    mint,
    !values['wallet-template-id'] && saved?.walletTemplateId === selectedId
      ? saved.roleTemplateIds
      : undefined,
  );
  const policyId = existing.additionalRoles[1]?.id;
  if (!policyId) throw new Error('Missing Scout role template.');
  const settingsFile = await open('.local/project.json', 'a+', 0o600);
  try {
    await settingsFile.chmod(0o600);
    await settingsFile.truncate(0);
    await settingsFile.writeFile(
      JSON.stringify({
        projectId: project.organizationId,
        policyId,
        walletTemplateId: existing.id,
        roleTemplateIds: [
          existing.initialRole.id,
          ...existing.additionalRoles.map((role) => role.id),
        ],
        programId,
        appOrigin,
      }),
    );
  } finally {
    await settingsFile.close();
  }
  console.log(
    `Project ${project.organizationId}. Wallet policy ${existing.id}. Additional roles ${existing.additionalRoles.map((role) => role.id).join(', ')}.`,
  );
} else
  throw new Error(
    'Connect this directory with Swig MCP app-env, then rerun the same setup command.',
  );
console.log(
  `Private keys stay in .local. Run npm run build, then npm start.\nUser portfolio: ${appOrigin}/\nDeveloper console: ${appOrigin}/admin`,
);
