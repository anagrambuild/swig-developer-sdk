import { Keypair } from '@solana/web3.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { agents } from '../src/assets';
import { SwigClient } from '@swig-wallet/developer-sdk';
import { z } from 'zod';
import {
  marketAddresses,
  DEVNET_GENESIS,
  decodeMarket,
} from '../server/market';
import { validateWalletPolicy } from '../server/policy';
import { connectDevnet } from '../server/devnet';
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
  let savedPolicyId: string | undefined;
  try {
    const saved = z
      .object({
        projectId: z.string(),
        walletTemplateId: z.string().optional(),
      })
      .parse(JSON.parse(await readFile('.local/project.json', 'utf8')));
    if (saved.projectId !== project.organizationId)
      throw new Error(
        'This directory belongs to a different project. Use a separate app directory for the connected project.',
      );
    savedPolicyId = saved.walletTemplateId;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
  }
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
  const selectedId = process.env.SWIG_WALLET_TEMPLATE_ID || savedPolicyId;
  const selected = selectedId
    ? await client.walletTemplates.get(selectedId)
    : null;
  if (selected) validateWalletPolicy(selected, mint);
  const templates = selected ? [selected] : await client.walletTemplates.list();
  const existing = templates.find((template) => {
    try {
      validateWalletPolicy(template, mint);
      return true;
    } catch {
      return false;
    }
  });
  if (!existing)
    throw new Error(
      'Create the workshop wallet policy together through Swig MCP: full-control Owner, then Scout, Sage and Spark with 250 PLAY per 216000 slots. Set SWIG_WALLET_TEMPLATE_ID to that saved wallet policy ID.',
    );
  const policyId = existing.additionalRoles[0]?.id;
  if (!policyId) throw new Error('Missing Scout role template.');
  await writeFile(
    '.local/project.json',
    JSON.stringify({
      projectId: project.organizationId,
      policyId,
      walletTemplateId: existing.id,
      programId,
    }),
    { mode: 0o600 },
  );
  console.log(
    `Project ${project.organizationId}. Wallet policy ${existing.id}. Agent roles ${existing.additionalRoles.map((role) => role.id).join(', ')}.`,
  );
} else
  console.log(
    'Agent keys are ready. Connect this directory with Swig MCP app-env, then run npm run setup again.',
  );
console.log('Private keys stay in .local. Run npm run build, then npm start.');
