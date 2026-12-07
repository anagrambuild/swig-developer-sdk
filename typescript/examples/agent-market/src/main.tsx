import { PhantomWalletAdapter } from '@solana/wallet-adapter-phantom';
import { VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { Buffer } from 'buffer';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import { agents, assets } from './assets';
import {
  challengeSchema,
  commandSchema,
  configSchema,
  deskSchema,
  flowSchema,
  loginSchema,
  type Command,
  type Desk,
  type WalletFlow,
} from './contracts';
import { percent, play } from './format';
import './style.css';

async function request(
  path: string,
  body?: Record<string, unknown>,
  owner?: string | null,
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(owner ? { 'X-Swig-Owner': owner } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000),
  });
  const data: unknown = await response.json();
  if (!response.ok) {
    const failure = z.object({ message: z.string() }).safeParse(data);
    throw new Error(
      failure.success
        ? failure.data.message
        : `Request failed (${response.status}). Resume your saved action.`,
    );
  }
  return data;
}

function MarketChart({ history }: { history: Desk['market']['history'] }) {
  if (history.length < 2)
    return (
      <div className="chart-empty">
        The market moves when agents trade.
        <span>Run a round to see the first ripple.</span>
      </div>
    );
  const values = history.map((item) => BigInt(item.index));
  const minimum = values.reduce((a, b) => (a < b ? a : b));
  const maximum = values.reduce((a, b) => (a > b ? a : b));
  const range = maximum - minimum || 1n;
  const points = values
    .map(
      (value, i) =>
        `${(i * 1000) / (values.length - 1)},${110 - Number(((value - minimum) * 90n) / range)}`,
    )
    .join(' ');
  return (
    <svg
      className="market-chart"
      viewBox="0 0 1000 130"
      role="img"
      aria-label="Shared market index over the latest confirmed trades"
      preserveAspectRatio="none"
    >
      <path d="M0 20 H1000 M0 65 H1000 M0 110 H1000" className="chart-grid" />
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

function App() {
  const phantom = useMemo(() => new PhantomWalletAdapter(), []);
  const [config, setConfig] = useState<z.infer<typeof configSchema> | null>(
    null,
  );
  const [desk, setDesk] = useState<Desk | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [activeRound, setActiveRound] = useState(0);
  const owner = useRef<string | null>(null);
  const generation = useRef(0);
  const stop = useRef(false);
  const failedSetups = useRef<Record<number, string>>({});
  const working = useRef(false);

  async function refresh(signal?: AbortSignal) {
    const current = generation.current;
    const next = deskSchema.parse(
      await request('/api/desk', undefined, undefined, signal),
    );
    if (generation.current === current && !signal?.aborted) setDesk(next);
    return next;
  }

  useEffect(() => {
    const controller = new AbortController();
    void request('/api/config', undefined, undefined, controller.signal)
      .then((data) => setConfig(configSchema.parse(data)))
      .catch((reason) => {
        if (!controller.signal.aborted) setError(String(reason));
      });
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        await refresh(controller.signal);
        if (!controller.signal.aborted) setConnectionError('');
      } catch (reason) {
        if (!controller.signal.aborted)
          setConnectionError(
            reason instanceof Error ? reason.message : 'Market unavailable.',
          );
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void tick(), 4000);
    };
    void tick();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    const invalidate = () => {
      generation.current += 1;
      owner.current = null;
      failedSetups.current = {};
      stop.current = true;
      setDesk(null);
      void request('/api/auth/logout', {}).catch(() =>
        setError('Reload to end the previous session before reconnecting.'),
      );
    };
    const changed = () => {
      if (owner.current && phantom.publicKey?.toBase58() !== owner.current)
        invalidate();
    };
    phantom.on('disconnect', invalidate);
    phantom.on('connect', changed);
    return () => {
      phantom.off('disconnect', invalidate);
      phantom.off('connect', changed);
    };
  }, [phantom]);

  async function signIn() {
    await phantom.connect();
    const publicKey = phantom.publicKey?.toBase58();
    if (!publicKey) throw new Error('Connect a Phantom account to continue.');
    if (owner.current === publicKey && desk?.owner === publicKey)
      return publicKey;
    const current = generation.current;
    const challenge = challengeSchema.parse(
      await request('/api/auth/challenge', { publicKey }),
    );
    const signature = await phantom.signMessage(
      new TextEncoder().encode(challenge.message),
    );
    if (
      generation.current !== current ||
      phantom.publicKey?.toBase58() !== publicKey
    )
      throw new Error('Phantom account changed. Reconnect before continuing.');
    const session = loginSchema.parse(
      await request('/api/auth/session', { signature: bs58.encode(signature) }),
    );
    if (generation.current !== current || session.owner !== publicKey)
      throw new Error('Sign-in account mismatch.');
    owner.current = publicKey;
    await refresh();
    return publicKey;
  }

  async function finishCommand(initial: Command, expectedOwner: string) {
    let command = initial;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (owner.current !== expectedOwner)
        throw new Error(
          'Account changed. The saved transaction can be resumed after sign-in.',
        );
      if (command.status === 'confirmed' || command.status === 'rejected') {
        await refresh();
        setNotice(command.message);
        return command;
      }
      let signedTransaction: string | undefined;
      if (command.status === 'sign') {
        setNotice(
          'Approve removal of this agent in Phantom. Your vault stays yours.',
        );
        const signed = await phantom.signTransaction(
          VersionedTransaction.deserialize(
            Buffer.from(command.transaction, 'base64'),
          ),
        );
        signedTransaction = Buffer.from(signed.serialize()).toString('base64');
      }
      await new Promise((resolve) => setTimeout(resolve, 900));
      if (owner.current !== expectedOwner)
        throw new Error(
          'Account changed. Reconnect to resume the saved transaction.',
        );
      command = commandSchema.parse(
        await request(
          '/api/commands/advance',
          {
            id: command.id,
            ...(signedTransaction ? { signedTransaction } : {}),
          },
          expectedOwner,
        ),
      );
    }
    throw new Error(
      'Devnet confirmation is taking longer. Resume the saved transaction from Activity; it will reuse the same transaction.',
    );
  }

  async function act(
    agent: number,
    kind: Command['kind'],
    expectedOwner: string,
  ) {
    return finishCommand(
      commandSchema.parse(
        await request('/api/agents/action', { agent, kind }, expectedOwner),
      ),
      expectedOwner,
    );
  }

  async function run(action: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'The action could not complete. Resume its saved transaction.',
      );
    } finally {
      working.current = false;
      setBusy(false);
      setActiveRound(0);
      void refresh().catch(() => {});
    }
  }

  async function activate() {
    const expectedOwner = await signIn();
    for (const agent of agents) {
      const existing = (await refresh()).vaults[agent.id];
      if (existing?.state === 'ready' || existing?.state === 'revoked')
        continue;
      let flow: WalletFlow | null = null;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        if (owner.current !== expectedOwner)
          throw new Error('Account changed. Reconnect to resume activation.');
        setNotice(
          `Agent ${agent.id + 1} of 3 · ${agent.name} · ${flow?.state === 'awaiting-approval' ? 'Approve the 250 PLAY allowance in Phantom.' : 'Setting up your Swig vault…'}`,
        );
        let signedTransaction: string | undefined;
        if (flow?.transaction) {
          const signed = await phantom.signTransaction(
            VersionedTransaction.deserialize(
              Buffer.from(flow.transaction, 'base64'),
            ),
          );
          signedTransaction = Buffer.from(signed.serialize()).toString(
            'base64',
          );
        }
        if (owner.current !== expectedOwner)
          throw new Error('Account changed. Reconnect to resume activation.');
        const retryFailedSignature = failedSetups.current[agent.id];
        flow = flowSchema.parse(
          await request(
            '/api/wallet/advance',
            {
              agent: agent.id,
              ...(signedTransaction ? { signedTransaction } : {}),
              ...(retryFailedSignature ? { retryFailedSignature } : {}),
            },
            expectedOwner,
          ),
        );
        delete failedSetups.current[agent.id];
        if (flow.owner !== expectedOwner)
          throw new Error('Wallet owner mismatch.');
        if (flow.state === 'failed') {
          if (flow.failedSignature)
            failedSetups.current[agent.id] = flow.failedSignature;
          throw new Error(
            `${agent.name}'s activation transaction failed. Click Activate to retry that confirmed failure.`,
          );
        }
        if (flow.state === 'ready') break;
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
      if (flow?.state !== 'ready')
        throw new Error(
          'Activation is still pending. Click Activate to resume.',
        );
      const current = await refresh();
      if (current.vaults[agent.id]?.state === 'unfunded')
        await act(agent.id, 'join', expectedOwner);
    }
    const activated = await refresh();
    const count = activated.vaults.filter(
      (vault) => vault.state === 'ready',
    ).length;
    setNotice(
      `${count} agents are ready. Each activated vault received 1,000 PLAY.`,
    );
  }

  async function swarm() {
    const expectedOwner = await signIn();
    stop.current = false;
    for (let round = 1; round <= 6 && !stop.current; round += 1) {
      setActiveRound(round);
      setNotice(
        `Swarm round ${round} of 6. Agents are choosing their next trades.`,
      );
      const current = await refresh();
      const active = current.vaults.filter(
        (vault) =>
          vault.state === 'ready' &&
          !vault.paused &&
          BigInt(vault.remaining ?? '0') > 0n,
      );
      if (!active.length)
        throw new Error(
          'Activate or resume an agent with remaining allowance first.',
        );
      const results = await Promise.allSettled(
        active.map((vault) => act(vault.id, 'trade', expectedOwner)),
      );
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
      if (
        results.some(
          (result) =>
            result.status === 'fulfilled' && result.value.status === 'rejected',
        )
      )
        break;
    }
    setNotice(
      stop.current
        ? 'Paused. Trades already in progress may still finish.'
        : 'Swarm run finished. Inspect each vault and its remaining allowance.',
    );
  }

  async function pauseAll() {
    stop.current = true;
    const expectedOwner = owner.current;
    if (!expectedOwner) return;
    try {
      await Promise.all(
        agents.map((agent) =>
          request(
            '/api/agents/pause',
            { agent: agent.id, paused: true },
            expectedOwner,
          ),
        ),
      );
      await refresh();
      setNotice(
        'Paused all agents. Trades already in progress may still finish.',
      );
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : 'Could not pause agents.',
      );
    }
  }

  const initialized =
    desk?.vaults.filter((vault) => vault.shares !== null) ?? [];
  const totalValue = initialized.reduce(
    (sum, vault) =>
      sum +
      BigInt(vault.cash ?? '0') +
      (vault.shares ?? []).reduce(
        (value, shares, i) =>
          value + BigInt(shares) * BigInt(desk?.market.prices[i] ?? '0'),
        0n,
      ),
    0n,
  );
  const pnl = totalValue - BigInt(initialized.length) * 1_000_000_000n;
  const ready = desk?.vaults.some((vault) => vault.state === 'ready') ?? false;
  const allActivated =
    desk?.vaults.every(
      (vault) => vault.state === 'ready' || vault.state === 'revoked',
    ) ?? false;

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Swig Practice Market home">
          <span className="brand-mark">s</span>
          <strong>
            swig<span> / practice market</span>
          </strong>
        </a>
        <div className="account">
          <span className="network-dot" />
          Devnet
          {desk?.owner ? (
            <button
              className="quiet"
              onClick={() =>
                void run(async () => {
                  await request('/api/auth/logout', {});
                  owner.current = null;
                  generation.current += 1;
                  setDesk(null);
                  await phantom.disconnect();
                })
              }
              disabled={busy}
            >
              {desk.owner.slice(0, 4)}…{desk.owner.slice(-4)} · Disconnect
            </button>
          ) : (
            <button
              className="quiet"
              disabled={busy || !config?.configured}
              onClick={() =>
                void run(async () => {
                  await signIn();
                })
              }
            >
              Connect Phantom ↗
            </button>
          )}
        </div>
      </header>
      <main>
        <section className={`intro ${initialized.length ? 'is-live' : ''}`}>
          <div>
            <p className="eyebrow">THE SWIG AGENT WORKSHOP</p>
            <h1>
              Let your agents trade.
              <br />
              <span>You set the limits.</span>
            </h1>
            <p className="intro-copy">
              Ten fictional shares. Three independent agents.
              <br />
              One market that reacts to every trade.
            </p>
          </div>
          <div className="value-summary">
            <p className="eyebrow">
              YOUR SWARM VALUE <span>PLAY</span>
            </p>
            <div className="big-value">
              {initialized.length ? play(totalValue) : '—'}
            </div>
            <p
              className={
                !initialized.length
                  ? 'muted'
                  : pnl < 0n
                    ? 'negative'
                    : 'positive'
              }
            >
              {initialized.length
                ? `${pnl >= 0n ? '+' : ''}${play(pnl)} PLAY`
                : 'Activate your agents to begin'}{' '}
              <span className="muted">
                {initialized.length ? 'since activation' : ''}
              </span>
            </p>
            <div className="simulation-label">
              <span>SIMULATED MARKET</span> Real Swig limits
            </div>
          </div>
        </section>
        {!config?.configured && (
          <aside className="setup-note">
            <strong>Connect your developer project</strong>
            <span>
              Ask Swig MCP to set up this practice app. Your project key stays
              on the local server.
            </span>
            <a
              href="https://dashboard.onswig.com/mcp"
              target="_blank"
              rel="noreferrer"
            >
              Open Developer Portal ↗
            </a>
          </aside>
        )}
        <div className="desk-toolbar">
          <div className="desk-title">
            <span
              className={`live-dot ${desk && !connectionError ? '' : 'offline'}`}
            />
            <h2>The trading floor</h2>
            <span className="muted">
              {desk
                ? `${desk.market.trades} confirmed trades`
                : 'Connecting to Devnet…'}
            </span>
          </div>
          <div className="toolbar-actions">
            {!allActivated && (
              <button
                className="primary"
                disabled={busy || !config?.configured || !desk}
                onClick={() => void run(activate)}
              >
                {busy && !ready ? 'Activating…' : 'Activate 3 agents'}{' '}
                <span>↗</span>
              </button>
            )}
            {ready && (
              <>
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() => void run(swarm)}
                >
                  {activeRound ? `Round ${activeRound} / 6` : '▶ Run swarm'}
                  <span>6 rounds</span>
                </button>
                <button className="secondary" onClick={() => void pauseAll()}>
                  Ⅱ Pause all
                </button>
              </>
            )}
          </div>
        </div>
        {!allActivated && config?.configured && (
          <p className="grant-explainer">
            Activation creates three vaults under your Phantom account. Approve
            one agent per vault: <strong>250 PLAY per 216,000 slots</strong>{' '}
            (about 24 hours). Each vault starts with 1,000 free PLAY. No SOL
            spending allowance.
          </p>
        )}
        <div className="feedback" aria-live="polite">
          {error || connectionError ? (
            <p className="error-message" role="alert">
              {error || connectionError}
            </p>
          ) : notice ? (
            <p>
              {busy && <span className="spinner" />}
              {notice}
            </p>
          ) : (
            <p>
              Prices are simulated. Balances, transactions, and spending limits
              are verified on Solana Devnet.
            </p>
          )}
        </div>
        <section className="index-panel" aria-label="Shared market index">
          <div>
            <span className="eyebrow">SHARED MARKET INDEX</span>
            <span className="muted">
              Latest {desk?.market.history.length ?? 0} trades · equal-weight
              basket
            </span>
          </div>
          <MarketChart history={desk?.market.history ?? []} />
        </section>
        <div className="floor-grid">
          <section className="market-panel">
            <div className="section-heading">
              <h3>The market</h3>
              <span className="muted">Prices in PLAY</span>
            </div>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Asset</th>
                    <th>Price</th>
                    <th>Last move</th>
                    <th>Your shares</th>
                  </tr>
                </thead>
                <tbody>
                  {assets.map((asset, i) => {
                    const price = desk?.market.prices[i];
                    const previous = desk?.market.previous[i];
                    const holdings =
                      desk?.vaults.reduce(
                        (sum, vault) => sum + BigInt(vault.shares?.[i] ?? '0'),
                        0n,
                      ) ?? 0n;
                    const direction =
                      price && previous ? BigInt(price) - BigInt(previous) : 0n;
                    return (
                      <tr key={asset.symbol}>
                        <td>
                          <div
                            className={`asset-emblem theme-${i < 4 ? 'machines' : i < 7 ? 'elements' : 'frontiers'}`}
                          >
                            {asset.symbol.slice(0, 1)}
                          </div>
                          <div className="asset-name">
                            <strong>{asset.symbol}</strong>
                            <span>
                              {asset.name} <i>· {asset.theme}</i>
                            </span>
                          </div>
                        </td>
                        <td className="numeric">
                          {price ? play(BigInt(price)) : '—'}
                        </td>
                        <td
                          className={`numeric ${direction < 0n ? 'negative' : direction > 0n ? 'positive' : 'muted'}`}
                        >
                          <span
                            key={`${i}-${desk?.market.trades}`}
                            className={direction ? 'price-change' : ''}
                          >
                            {price && previous
                              ? percent(BigInt(price), BigInt(previous))
                              : '—'}
                          </span>
                        </td>
                        <td className="numeric muted">
                          {holdings ? holdings.toString() : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="market-caption">
              Trades nudge one share, ripple through its theme, and move the
              wider market. Small random shocks keep each round different.
            </p>
          </section>
          <section className="agents-panel">
            <div className="section-heading">
              <h3>Your agents</h3>
              <span className="muted">3 separate Swig vaults</span>
            </div>
            {agents.map((agent) => {
              const vault = desk?.vaults[agent.id];
              const remaining = BigInt(vault?.remaining ?? '0');
              const value =
                BigInt(vault?.cash ?? '0') +
                (vault?.shares ?? []).reduce(
                  (sum, shares, i) =>
                    sum +
                    BigInt(shares) * BigInt(desk?.market.prices[i] ?? '0'),
                  0n,
                );
              const gain = value - 1_000_000_000n;
              const funded =
                vault?.shares !== null && vault?.shares !== undefined;
              const pending = desk?.activity.find(
                (item) =>
                  item.agent === agent.id &&
                  ['sign', 'submit', 'confirm'].includes(item.status),
              );
              const latest = desk?.activity.find(
                (item) => item.agent === agent.id,
              );
              return (
                <article className="agent" key={agent.id}>
                  <div className="agent-heading">
                    <div
                      className={`agent-avatar agent-${agent.id}`}
                      aria-hidden="true"
                    >
                      {agent.id === 0 ? '⌁' : agent.id === 1 ? '◇' : '✳'}
                    </div>
                    <div>
                      <h4>{agent.name}</h4>
                      <p>{agent.strategy}</p>
                    </div>
                    <span
                      className={`agent-status ${vault?.state === 'ready' && !vault.paused ? 'active' : ''}`}
                    >
                      {pending
                        ? 'Pending'
                        : vault?.state === 'revoked'
                          ? 'Revoked'
                          : vault?.paused
                            ? 'Paused'
                            : vault?.state === 'ready'
                              ? 'Active'
                              : 'Not active'}
                    </span>
                  </div>
                  <div className="agent-values">
                    <div>
                      <span>Vault value</span>
                      <strong>
                        {funded ? play(value) : '—'} <small>PLAY</small>
                      </strong>
                    </div>
                    <div>
                      <span>Gain / loss</span>
                      <strong
                        className={
                          !funded
                            ? 'muted'
                            : gain < 0n
                              ? 'negative'
                              : 'positive'
                        }
                      >
                        {funded ? `${gain >= 0n ? '+' : ''}${play(gain)}` : '—'}
                      </strong>
                    </div>
                  </div>
                  <div className="allowance-label">
                    <span>
                      {vault?.state === 'inactive' || !vault
                        ? 'Limit after activation'
                        : 'Spending allowance'}
                    </span>
                    <strong>
                      {vault?.remaining !== null &&
                      vault?.remaining !== undefined
                        ? play(remaining)
                        : '250.00'}{' '}
                      <span>/ 250 PLAY</span>
                    </strong>
                  </div>
                  <meter
                    min="0"
                    max="250"
                    value={Number(remaining / 1_000_000n)}
                    aria-label={`${agent.name} remaining PLAY allowance`}
                  />
                  <p className="window-note">
                    Renews every 216,000 slots · approximately 24h
                  </p>
                  <div className="agent-actions">
                    {pending ? (
                      <button
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const account = await signIn();
                            const command = commandSchema.parse(
                              await request(
                                '/api/commands/advance',
                                { id: pending.id },
                                account,
                              ),
                            );
                            await finishCommand(command, account);
                          })
                        }
                      >
                        Resume transaction ↗
                      </button>
                    ) : (
                      vault?.state === 'ready' && (
                        <>
                          <button
                            disabled={busy || vault.paused}
                            onClick={() =>
                              void run(async () => {
                                await act(agent.id, 'trade', await signIn());
                              })
                            }
                          >
                            Trade ↗
                          </button>
                          <button
                            disabled={busy || vault.paused}
                            onClick={() =>
                              void run(async () => {
                                await act(agent.id, 'probe', await signIn());
                              })
                            }
                          >
                            Test limit &gt;250
                          </button>
                          <button
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                const account = await signIn();
                                await request(
                                  '/api/agents/pause',
                                  { agent: agent.id, paused: !vault.paused },
                                  account,
                                );
                                await refresh();
                              })
                            }
                          >
                            {vault.paused ? 'Resume' : 'Pause'}
                          </button>
                          <button
                            className="danger"
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                await act(agent.id, 'revoke', await signIn());
                              })
                            }
                          >
                            Revoke
                          </button>
                        </>
                      )
                    )}
                    {vault?.state === 'unfunded' && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            await act(agent.id, 'join', await signIn());
                          })
                        }
                      >
                        Claim 1,000 PLAY
                      </button>
                    )}
                  </div>
                  {latest?.status === 'rejected' && (
                    <p className="inline-rejection">{latest.message}</p>
                  )}
                  {vault?.state === 'ready' && (
                    <details>
                      <summary>Vault details</summary>
                      <p>
                        Cash: {play(BigInt(vault.cash ?? '0'))} PLAY · SOL:{' '}
                        {String(BigInt(vault.sol ?? '0') / 1_000_000n)} mSOL
                      </p>
                      <p>
                        Any program may be called within this PLAY limit. The
                        agent cannot manage roles or spend SOL.
                      </p>
                      <a
                        href={`https://explorer.solana.com/address/${vault.wallet}?cluster=devnet`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        View vault on Solana ↗
                      </a>
                    </details>
                  )}
                </article>
              );
            })}
          </section>
        </div>
        <section className="activity-panel">
          <div className="section-heading">
            <h3>Your activity</h3>
            <span className="muted">Confirmed actions & guardrail checks</span>
          </div>
          {desk?.activity.length ? (
            <ol>
              {desk.activity.slice(0, 8).map((item) => (
                <li key={item.id}>
                  <span className={`receipt-dot ${item.status}`} />
                  <div>
                    <strong>{agents[item.agent]?.name}</strong>{' '}
                    {item.order
                      ? `${item.order.buy ? 'buy' : 'sell'} ${item.order.quantity} ${assets[item.order.asset]?.symbol ?? 'shares'}`
                      : item.kind === 'join'
                        ? 'Practice tokens'
                        : 'Agent revocation'}
                    <small>{item.message}</small>
                  </div>
                  <span className={`receipt-status ${item.status}`}>
                    {item.limitRejected
                      ? 'Limit enforced'
                      : item.status === 'rejected'
                        ? 'Rejected'
                        : item.status === 'confirmed'
                          ? 'Confirmed'
                          : 'Pending'}
                  </span>
                  {item.signature && (
                    <a
                      href={`https://explorer.solana.com/tx/${item.signature}?cluster=devnet`}
                      target="_blank"
                      rel="noreferrer"
                      aria-label="View transaction"
                    >
                      ↗
                    </a>
                  )}
                </li>
              ))}
            </ol>
          ) : (
            <div className="activity-empty">
              Your agents’ first trades will appear here.
            </div>
          )}
        </section>
        <footer>
          <span>
            Fictional assets & predictable demo randomness. PLAY has no monetary
            value.
          </span>
          <a
            href="https://build.onswig.com/developer-sdk/custom-execution"
            target="_blank"
            rel="noreferrer"
          >
            Build with Swig ↗
          </a>
        </footer>
      </main>
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('App root is missing.');
createRoot(root).render(<App />);
