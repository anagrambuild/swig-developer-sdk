import { Connection, Keypair } from '@solana/web3.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { agents } from '../src/assets';
import { SwigClient } from '@swig-wallet/developer-sdk';
import {
  marketAddresses,
  AGENT_BUDGET,
  WINDOW,
  DEVNET_GENESIS,
  decodeMarket,
} from '../server/market';
import { validateMarketPolicy } from '../server/policy';
import { PublicKey } from '@solana/web3.js';
import deployment from '../deployment.json';

process.umask(0o077);
await mkdir('.local', { recursive: true, mode: 0o700 });
for (const agent of agents) {
  const path = `.local/agent-${agent.id}.json`;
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
  console.log(`${agent.name}: ${key.publicKey.toBase58()}`);
}
if (process.env.SWIG_API_KEY) {
  const client = new SwigClient({
    apiKey: process.env.SWIG_API_KEY,
    network: 'devnet',
  });
  const project = await client.getProjectSummary({ network: 'devnet' });
  const programId = process.env.MARKET_PROGRAM_ID || deployment.programId;
  const program = new PublicKey(programId);
  const rpc = new Connection(
    process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com',
    {
      commitment: 'confirmed',
      disableRetryOnRateLimit: true,
      fetch: (url, options) =>
        fetch(url, { ...options, signal: AbortSignal.timeout(20_000) }),
    },
  );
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
  const selected = process.env.SWIG_WALLET_TEMPLATE_ID
    ? await client.walletTemplates.get(process.env.SWIG_WALLET_TEMPLATE_ID)
    : null;
  if (selected) validateMarketPolicy(selected, mint);
  const templates = selected ? [selected] : await client.walletTemplates.list();
  const existing = templates.find((template) => {
    try {
      validateMarketPolicy(template, mint);
      return true;
    } catch {
      return false;
    }
  });
  let policyId = existing?.id;
  if (!policyId) {
    const ownerRole = await client.roleTemplates.create({
      name: 'Practice market owner',
      permissions: [{ type: 'all' }],
    });
    const agentRole = await client.roleTemplates.create({
      name: 'Practice agent · 250 PLAY',
      permissions: [
        { type: 'programAll' },
        {
          type: 'tokenRecurringLimit',
          mint,
          recurringAmount: AGENT_BUDGET.toString(),
          window: WINDOW.toString(),
        },
      ],
    });
    const policy = await client.walletTemplates.create({
      name: 'Devnet Practice Market',
      description:
        'Owner control and a scoped agent: 250 fictional PLAY per 216000 slots (approximately 24 hours). Any program within this token limit; no SOL spending or authority management.',
      initialRoleTemplateId: ownerRole.roleTemplateId,
      additionalRoleTemplateIds: [agentRole.roleTemplateId],
    });
    policyId = policy.walletTemplateId;
  }
  await writeFile(
    '.local/project.json',
    JSON.stringify({ projectId: project.organizationId, policyId, programId }),
    { mode: 0o600 },
  );
  console.log(
    `Project ${project.organizationId}. Saved practice policy ${policyId}.`,
  );
} else
  console.log(
    'Agent keys are ready. Connect this directory with Swig MCP app-env, then run npm run setup again.',
  );
console.log('Private keys stay in .local. Run npm run build, then npm start.');
