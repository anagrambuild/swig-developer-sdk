import { PublicKey } from '@solana/web3.js';
import { SwigDeveloperSdkError } from '@swig-wallet/developer-sdk';
import bs58 from 'bs58';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { join } from 'node:path';
import { z } from 'zod';
import { type TradingDesk } from './desk';
import { type DeveloperAccess } from './developer';
import { getCommand, saveCommand } from './commands';

export function createApp(
  desk: TradingDesk,
  developer: DeveloperAccess,
  policyName: string,
) {
  const app = express();
  app.disable('x-powered-by');
  const state = desk.state;
  const origin = 'http://127.0.0.1:4175';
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

  function requireDeveloper(request: Request): void {
    if (!developer.authenticated(cookie(request, 'swig_developer')))
      throw new AppError(
        401,
        'DEVELOPER_LOGIN_REQUIRED',
        'Open the private developer launcher on this computer.',
      );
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
      configured: !!desk.client && !!desk.walletTemplateId,
      network: 'devnet',
      policyId: desk.policyId,
      walletTemplateId: desk.walletTemplateId,
      policyName,
      agentPublicKeys: desk.keys.map((key) => key.publicKey.toBase58()),
      programId: desk.program.toBase58(),
    });
  });

  app.post('/api/auth/challenge', (req, res) => {
    const { publicKey } = z
      .object({ publicKey: z.string().min(32).max(44) })
      .strict()
      .parse(req.body);
    const owner = new PublicKey(publicKey);
    if (!PublicKey.isOnCurve(owner.toBytes()))
      throw new AppError(
        400,
        'INVALID_OWNER',
        'Use a Phantom signing account.',
      );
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

  app.post('/api/wallet/create', async (req, res) => {
    const owner = sessionOwner(req);
    if (desk.busy.has(owner))
      throw new AppError(
        409,
        'IN_PROGRESS',
        'The wallet is processing an action.',
      );
    desk.busy.add(owner);
    try {
      const command = await desk.create(owner);
      res.json(await desk.advance(command));
    } finally {
      desk.busy.delete(owner);
    }
  });

  app.post('/api/admin/session', (req, res) => {
    const { token } = z
      .object({ token: z.string().length(64) })
      .strict()
      .parse(req.body);
    const session = developer.login(token);
    res.cookie('swig_developer', session, {
      httpOnly: true,
      sameSite: 'strict',
      maxAge: 3_600_000,
      path: '/api/admin',
    });
    res.json({ ok: true });
  });

  app.post('/api/admin/logout', (req, res) => {
    developer.logout(cookie(req, 'swig_developer'));
    res.clearCookie('swig_developer', { path: '/api/admin' });
    res.json({ ok: true });
  });

  app.use('/api/admin', (req, _res, next) => {
    requireDeveloper(req);
    next();
  });

  app.get('/api/admin/wallets', (_req, res) => {
    res.json({
      wallets: state
        .appWallets()
        .filter(
          (wallet) =>
            getCommand(state, wallet.owner, wallet.creationId)?.status ===
            'confirmed',
        )
        .map(({ owner, wallet, config }) => ({ owner, wallet, config })),
    });
  });

  app.get('/api/admin/desk', async (req, res) => {
    const { owner } = z
      .object({ owner: z.string().min(32).max(44) })
      .parse(req.query);
    const wallet = state.appWallet(owner);
    if (!wallet || state.selectedWallet(owner)?.config !== wallet.config)
      throw new AppError(
        404,
        'NOT_FOUND',
        'Select an application wallet created by this project.',
      );
    res.json(await desk.snapshot(owner));
  });

  app.post('/api/admin/trade', async (req, res) => {
    const { owner, agent, kind } = z
      .object({
        owner: z.string().min(32).max(44),
        agent: z.number().int().min(0).max(2),
        kind: z.enum(['trade', 'probe']),
      })
      .strict()
      .parse(req.body);
    const wallet = state.appWallet(owner);
    if (!wallet || state.selectedWallet(owner)?.config !== wallet.config)
      throw new AppError(
        404,
        'NOT_FOUND',
        'Select an application wallet created by this project.',
      );
    if (desk.busy.has(owner))
      throw new AppError(
        409,
        'IN_PROGRESS',
        'This wallet is processing a transaction.',
      );
    desk.busy.add(owner);
    try {
      let command = await desk.prepare(owner, agent, kind);
      if (command.status === 'submit') command = await desk.advance(command);
      res.json(command);
    } finally {
      desk.busy.delete(owner);
    }
  });

  app.post('/api/admin/commands/advance', async (req, res) => {
    const { owner, id } = z
      .object({ owner: z.string().min(32).max(44), id: z.string().uuid() })
      .strict()
      .parse(req.body);
    const command = getCommand(state, owner, id);
    if (
      !command ||
      !['trade', 'probe'].includes(command.kind) ||
      state.appWallet(owner)?.config !== command.config
    )
      throw new AppError(404, 'NOT_FOUND', 'Developer trade not found.');
    if (desk.busy.has(owner))
      throw new AppError(
        409,
        'IN_PROGRESS',
        'This wallet is processing a transaction.',
      );
    desk.busy.add(owner);
    try {
      res.json(await desk.advance(command));
    } finally {
      desk.busy.delete(owner);
    }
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
        kind: z.enum(['grant', 'join', 'revoke']),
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
    if (!command)
      throw new AppError(404, 'NOT_FOUND', 'Transaction not found.');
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
    if (
      (command.kind === 'trade' || command.kind === 'probe') &&
      state.appWallet(owner)?.config === command.config
    )
      throw new AppError(
        403,
        'DEVELOPER_REQUIRED',
        'Resume this trade in the developer console.',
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
    res
      .status(404)
      .json({ code: 'NOT_FOUND', message: 'Unknown app endpoint.' }),
  );
  app.use(
    (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (error instanceof AppError) {
        res
          .status(error.status)
          .json({ code: error.code, message: error.message });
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
    },
  );

  app.use(express.static(join(process.cwd(), 'dist')));
  app.get('/admin', (_req, res) =>
    res.sendFile('index.html', { root: join(process.cwd(), 'dist') }),
  );
  return app;
}
