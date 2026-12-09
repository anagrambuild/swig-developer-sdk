import { z } from 'zod';
import {
  challengeSchema,
  commandSchema,
  configSchema,
  deskSchema,
  walletsSchema,
  walletSchema,
  loginSchema,
  developerWalletsSchema,
  type Command,
  type Desk,
} from './contracts';

export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// Only errors share handling. Each endpoint owns its request and validates its
// response before anything reaches the component.
async function requireSuccess(response: Response): Promise<void> {
  if (response.ok) return;
  const data: unknown = await response.json().catch(() => null);
  const failure = z.object({ message: z.string() }).safeParse(data);
  throw new RequestError(
    response.status,
    failure.success
      ? failure.data.message
      : `Request failed (${response.status}). Resume your saved action.`,
  );
}

export async function fetchDesk(signal?: AbortSignal): Promise<Desk> {
  const response = await fetch('/api/desk', {
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  return deskSchema.parse(await response.json());
}

export async function fetchConfig(
  signal?: AbortSignal,
): Promise<z.infer<typeof configSchema>> {
  const response = await fetch('/api/config', {
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  return configSchema.parse(await response.json());
}

export async function challengeOwner(
  publicKey: string,
): Promise<z.infer<typeof challengeSchema>> {
  const response = await fetch('/api/auth/challenge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publicKey }),
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  return challengeSchema.parse(await response.json());
}

export async function authenticateOwner(
  signature: string,
): Promise<z.infer<typeof loginSchema>> {
  const response = await fetch('/api/auth/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ signature }),
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  return loginSchema.parse(await response.json());
}

export async function logout(): Promise<void> {
  const response = await fetch('/api/auth/logout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  z.object({ ok: z.literal(true) }).parse(await response.json());
}

export async function advanceCommand(
  owner: string,
  id: string,
  signedTransaction?: string,
): Promise<Command> {
  const response = await fetch('/api/commands/advance', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Swig-Owner': owner },
    body: JSON.stringify({
      id,
      ...(signedTransaction ? { signedTransaction } : {}),
    }),
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  return commandSchema.parse(await response.json());
}

export async function prepareAction(
  owner: string,
  agent: number,
  kind: Command['kind'],
): Promise<Command> {
  const response = await fetch('/api/agents/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Swig-Owner': owner },
    body: JSON.stringify({ agent, kind }),
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  return commandSchema.parse(await response.json());
}

export async function discoverWallets(owner: string) {
  const response = await fetch('/api/wallets', {
    headers: { 'X-Swig-Owner': owner },
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  return walletsSchema.parse(await response.json()).wallets;
}

export async function selectWallet(
  owner: string,
  config: string,
): Promise<void> {
  const response = await fetch('/api/wallet/select', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Swig-Owner': owner },
    body: JSON.stringify({ config }),
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  walletSchema.parse(await response.json());
}

export async function pauseAgent(
  owner: string,
  agent: number,
  paused: boolean,
): Promise<void> {
  const response = await fetch('/api/agents/pause', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Swig-Owner': owner },
    body: JSON.stringify({ agent, paused }),
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  z.object({ ok: z.literal(true) }).parse(await response.json());
}

export async function cancelApproval(
  owner: string,
  id: string,
): Promise<Command> {
  const response = await fetch('/api/commands/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Swig-Owner': owner },
    body: JSON.stringify({ id }),
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  return commandSchema.parse(await response.json());
}

export async function createAppWallet(owner: string): Promise<Command> {
  const response = await fetch('/api/wallet/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Swig-Owner': owner },
    body: '{}',
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  return commandSchema.parse(await response.json());
}

export async function loginDeveloper(token: string): Promise<void> {
  const response = await fetch('/api/admin/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  z.object({ ok: z.literal(true) }).parse(await response.json());
}

export async function logoutDeveloper(): Promise<void> {
  const response = await fetch('/api/admin/logout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  z.object({ ok: z.literal(true) }).parse(await response.json());
}

export async function fetchDeveloperWallets(signal?: AbortSignal) {
  const response = await fetch('/api/admin/wallets', {
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  return developerWalletsSchema.parse(await response.json()).wallets;
}

export async function fetchDeveloperDesk(
  owner: string,
  signal?: AbortSignal,
): Promise<Desk> {
  const response = await fetch(
    '/api/admin/desk?' + new URLSearchParams({ owner }),
    {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
    },
  );
  await requireSuccess(response);
  return deskSchema.parse(await response.json());
}

export async function trade(
  owner: string,
  agent: number,
  kind: 'trade' | 'probe',
): Promise<Command> {
  const response = await fetch('/api/admin/trade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, agent, kind }),
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  return commandSchema.parse(await response.json());
}

export async function advanceDeveloperTrade(
  owner: string,
  id: string,
): Promise<Command> {
  const response = await fetch('/api/admin/commands/advance', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner, id }),
    signal: AbortSignal.timeout(30_000),
  });
  await requireSuccess(response);
  return commandSchema.parse(await response.json());
}
