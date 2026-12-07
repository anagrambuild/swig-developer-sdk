import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import deployment from '../deployment.json';
import {
  DEVNET_GENESIS,
  decodeMarket,
  initializeInstruction,
  marketAddresses,
} from '../server/market';

const rpc = new Connection(
  process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com',
  'confirmed',
);
if ((await rpc.getGenesisHash()) !== DEVNET_GENESIS)
  throw new Error('Refusing to initialize outside Solana Devnet.');
const program = new PublicKey(
  process.env.MARKET_PROGRAM_ID || deployment.programId,
);
const executable = await rpc.getAccountInfo(program);
if (
  !executable?.executable ||
  !executable.owner.equals(
    new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'),
  )
)
  throw new Error(
    'Deploy the reviewed practice-market program to Devnet first.',
  );
const { market, mint } = marketAddresses(program);
const existing = await rpc.getAccountInfo(market);
if (existing?.owner.equals(program)) {
  decodeMarket(existing.data);
  console.log(`Existing market: ${market.toBase58()}`);
} else {
  const secret = z
    .array(z.number().int().min(0).max(255))
    .length(64)
    .parse(
      JSON.parse(
        await readFile(
          process.env.MARKET_DEPLOYER_KEYPAIR || '.local/deployer.json',
          'utf8',
        ),
      ),
    );
  const payer = Keypair.fromSecretKey(Uint8Array.from(secret));
  const signature = await sendAndConfirmTransaction(
    rpc,
    new Transaction().add(initializeInstruction(program, payer.publicKey)),
    [payer],
    { commitment: 'confirmed' },
  );
  const initialized = await rpc.getAccountInfo(market);
  if (!initialized?.owner.equals(program))
    throw new Error('Market initialization is not visible yet.');
  decodeMarket(initialized.data);
  console.log(`Confirmed market initialization: ${signature}`);
}
console.log(
  `Program: ${program.toBase58()}\nMarket: ${market.toBase58()}\nPLAY mint: ${mint.toBase58()}`,
);
