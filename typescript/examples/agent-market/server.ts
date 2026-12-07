import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

import { Keypair, PublicKey } from '@solana/web3.js';
import { SwigClient, SwigDeveloperSdkError } from '@swig-wallet/developer-sdk';
import bs58 from 'bs58';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { join } from 'node:path';

import { z } from 'zod';

import { DemoState } from './server/state';
import { TradingDesk } from './server/desk';
import { connectDevnet } from './server/devnet';
import { getCommand, saveCommand } from './server/commands';
import { DEVNET_GENESIS } from './server/market';
import { agents } from './src/assets';
import deployment from './deployment.json';

const origin = 'http://127.0.0.1:4175';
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
let settings = {
  projectId: 'unconnected',
  policyId: '',
  programId: deployment.programId,
};
try {
  settings = z
    .object({
      projectId: z.string(),
      policyId: z.string(),
      programId: z.string(),
    })
    .parse(JSON.parse(await readFile(join(directory, 'project.json'), 'utf8')));
} catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
    throw error;
}
const program = new PublicKey(
  process.env.MARKET_PROGRAM_ID || settings.programId,
);
const policyId = process.env.SWIG_ROLE_TEMPLATE_ID || settings.policyId;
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
const desk = new TradingDesk(swig, connection, program, state, keys, policyId);
const app = express();
app.disable('x-powered-by');
const server = createServer(app);
// A single local process owns both this listener and the database. Do not run
// replicas without replacing this serialization with a shared job owner.

class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function cookie(request: Request, name: string): string {
  const part = request.headers.cookie
    ?.split(';')
    .map((item) => item.trim())
    .find((item) => item.startsWith(`${name}=`));
  const value = part?.slice(name.length + 1) ?? '';
  return /^[a-f0-9]{64}$/.test(value) ? value : '';
}

function sessionOwner(request: Request): string {
  const owner = state.sessionOwner(cookie(request, 'swig_session'));
  if (!owner)
    throw new AppError(
      401,
      'LOGIN_REQUIRED',
      'Connect Phantom and approve the sign-in message.',
    );
  if (request.headers['x-swig-owner'] !== owner)
    throw new AppError(
      409,
      'OWNER_CHANGED',
      'The signed-in account changed. Reconnect Phantom before continuing.',
    );
  return owner;
}

app.use((req, res, next) => {
  if (req.headers.host !== '127.0.0.1:4175') {
    res.status(403).end('Open http://127.0.0.1:4175');
    return;
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.headers.origin !== origin) {
      res.status(403).json({
        code: 'INVALID_ORIGIN',
        message: 'Open the app locally to continue.',
      });
      return;
    }
  }
  next();
});
app.use(express.json({ limit: '16kb' }));

app.get('/api/config', (_req, res) => {
  res.json({
    configured: !!swig && !!policyId,
    network: 'devnet',
    policyId,
    agentPublicKeys: keys.map((key) => key.publicKey.toBase58()),
    programId: program.toBase58(),
  });
});

app.post('/api/auth/challenge', (req, res) => {
  const { publicKey } = z
    .object({ publicKey: z.string().min(32).max(44) })
    .strict()
    .parse(req.body);
  const owner = new PublicKey(publicKey);
  if (!PublicKey.isOnCurve(owner.toBytes()))
    throw new AppError(400, 'INVALID_OWNER', 'Use a Phantom signing account.');
  const challenge = state.issueChallenge(owner.toBase58(), origin);
  res.cookie('swig_challenge', challenge.id, {
    httpOnly: true,
    sameSite: 'strict',
    maxAge: 300_000,
    path: '/api/auth',
  });
  res.json({ message: challenge.message });
});

app.post('/api/auth/session', (req, res) => {
  const { signature } = z
    .object({ signature: z.string().min(64).max(90) })
    .strict()
    .parse(req.body);
  const session = state.authenticate(
    cookie(req, 'swig_challenge'),
    bs58.decode(signature),
  );
  res.clearCookie('swig_challenge', { path: '/api/auth' });
  res.cookie('swig_session', session.token, {
    httpOnly: true,
    sameSite: 'strict',
    maxAge: 3_600_000,
  });
  res.json({ owner: session.owner });
});

app.post('/api/auth/logout', (req, res) => {
  state.logout(cookie(req, 'swig_session'));
  res.clearCookie('swig_session');
  res.json({ ok: true });
});

app.get('/api/wallets', async (req, res) => {
  const owner = sessionOwner(req);
  res.json({ wallets: await desk.discover(owner) });
});

app.post('/api/wallet/select', async (req, res) => {
  const owner = sessionOwner(req);
  const { config } = z
    .object({ config: z.string().min(32).max(44) })
    .strict()
    .parse(req.body);
  if (desk.busy.has(owner))
    throw new AppError(
      409,
      'IN_PROGRESS',
      'Wait for the wallet action to finish.',
    );
  desk.busy.add(owner);
  try {
    res.json(await desk.select(owner, config));
  } finally {
    desk.busy.delete(owner);
  }
});

app.get('/api/desk', async (req, res) => {
  const owner = state.sessionOwner(cookie(req, 'swig_session'));
  res.json(await desk.snapshot(owner));
});

app.post('/api/agents/pause', (req, res) => {
  const owner = sessionOwner(req);
  const body = z
    .object({ agent: z.number().int().min(0).max(2), paused: z.boolean() })
    .strict()
    .parse(req.body);
  desk.pause(owner, body.agent, body.paused);
  res.json({ ok: true });
});

app.post('/api/agents/action', async (req, res) => {
  const owner = sessionOwner(req);
  const body = z
    .object({
      agent: z.number().int().min(0).max(2),
      kind: z.enum(['grant', 'join', 'trade', 'probe', 'revoke']),
    })
    .strict()
    .parse(req.body);
  const lock = owner;
  if (desk.busy.has(lock))
    throw new AppError(
      409,
      'IN_PROGRESS',
      'This wallet is processing a transaction.',
    );
  desk.busy.add(lock);
  try {
    let command = await desk.prepare(owner, body.agent, body.kind);
    if (command.status === 'submit') command = await desk.advance(command);
    res.json(command);
  } finally {
    desk.busy.delete(lock);
  }
});

app.post('/api/commands/cancel', (req, res) => {
  const owner = sessionOwner(req);
  const { id } = z.object({ id: z.string().uuid() }).strict().parse(req.body);
  const command = getCommand(state, owner, id);
  if (!command) throw new AppError(404, 'NOT_FOUND', 'Transaction not found.');
  if (desk.busy.has(owner))
    throw new AppError(
      409,
      'IN_PROGRESS',
      'Wait for the current action to finish.',
    );
  if (command.status !== 'sign')
    throw new AppError(
      409,
      'ALREADY_SUBMITTED',
      'Only an unsigned owner approval can be canceled. Resume submitted transactions.',
    );
  const canceled = {
    ...command,
    status: 'rejected' as const,
    message: 'Owner approval canceled before submission.',
  };
  saveCommand(state, canceled);
  res.json(canceled);
});

app.post('/api/commands/advance', async (req, res) => {
  const owner = sessionOwner(req);
  const body = z
    .object({
      id: z.string().uuid(),
      signedTransaction: z.string().max(5000).optional(),
    })
    .strict()
    .parse(req.body);
  const command = getCommand(state, owner, body.id);
  if (!command)
    throw new AppError(
      404,
      'NOT_FOUND',
      'This transaction does not belong to the signed-in owner.',
    );
  const lock = owner;
  if (desk.busy.has(lock))
    throw new AppError(
      409,
      'IN_PROGRESS',
      'This wallet is processing a transaction.',
    );
  desk.busy.add(lock);
  try {
    res.json(await desk.advance(command, body.signedTransaction));
  } finally {
    desk.busy.delete(lock);
  }
});

app.use('/api', (_req, res) =>
  res.status(404).json({ code: 'NOT_FOUND', message: 'Unknown app endpoint.' }),
);
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof AppError) {
    res.status(error.status).json({ code: error.code, message: error.message });
    return;
  }
  if (error instanceof z.ZodError) {
    res.status(400).json({
      code: 'INVALID_INPUT',
      message: 'The request contains invalid or missing fields.',
    });
    return;
  }
  if (error instanceof SwigDeveloperSdkError) {
    console.error('Swig request failed', {
      code: error.code,
      statusCode: error.statusCode,
    });
    res.status(502).json({
      code: error.code,
      message: `Swig request failed (${error.code}, HTTP ${error.statusCode}). Check your project key, policy access and paymaster. The saved attempt has been retained.`,
    });
    return;
  }
  console.error('App request failed', {
    type: error instanceof Error ? error.name : 'unknown',
  });
  res.status(400).json({
    code: 'REQUEST_FAILED',
    message:
      error instanceof Error
        ? error.message
        : 'The request could not be verified. Resume the saved action.',
  });
});

app.use(express.static(join(process.cwd(), 'dist')));
server.listen(4175, '127.0.0.1', () =>
  console.log(`Swig demo: ${origin}\nSDK configured: ${Boolean(swig)}`),
);
server.on('error', (error) => {
  console.error('Server could not start', error.message);
  process.exitCode = 1;

  state.db.close();
});
