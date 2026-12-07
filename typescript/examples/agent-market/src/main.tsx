import { PhantomWalletAdapter } from '@solana/wallet-adapter-phantom';
import { VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { Buffer } from 'buffer';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import { agents, assets } from './assets';
import { configSchema, type Command, type Desk } from './contracts';
import { percent, play } from './format';
import {
  fetchDesk,
  fetchConfig,
  logout,
  challengeOwner,
  authenticateOwner,
  advanceCommand,
  prepareAction,
  discoverWallets,
  selectWallet,
  pauseAgent,
  cancelApproval,
} from './api';
import './style.css';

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
  const [walletConfig, setWalletConfig] = useState('');
  const [knownWallets, setKnownWallets] = useState<
    Array<{ wallet: string; config: string }>
  >([]);
  const working = useRef(false);

  async function refresh(signal?: AbortSignal) {
    const current = generation.current;
    const next = await fetchDesk(signal);
    if (generation.current === current && !signal?.aborted) setDesk(next);
    return next;
  }

  useEffect(() => {
    const controller = new AbortController();
    void fetchConfig(controller.signal)
      .then(setConfig)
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
      setWalletConfig('');
      setKnownWallets([]);
      stop.current = true;
      setDesk(null);
      void logout().catch(() =>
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
    if (phantom.readyState !== 'Installed')
      throw new Error(
        'Install the Phantom browser extension, then reload this page.',
      );
    setNotice('Connecting to Phantom. Unlock the extension if prompted.');
    await phantom.connect();
    const publicKey = phantom.publicKey?.toBase58();
    if (!publicKey) throw new Error('Connect a Phantom account to continue.');
    if (owner.current === publicKey && desk?.owner === publicKey)
      return publicKey;
    const current = generation.current;
    const challenge = await challengeOwner(publicKey);
    setNotice('Approve the Devnet sign-in message in Phantom.');
    const signature = await phantom.signMessage(
      new TextEncoder().encode(challenge.message),
    );
    if (
      generation.current !== current ||
      phantom.publicKey?.toBase58() !== publicKey
    )
      throw new Error('Phantom account changed. Reconnect before continuing.');
    const session = await authenticateOwner(bs58.encode(signature));
    if (generation.current !== current || session.owner !== publicKey)
      throw new Error('Sign-in account mismatch.');
    owner.current = publicKey;
    const currentDesk = await refresh();
    if (currentDesk.wallet) setWalletConfig(currentDesk.wallet.config);
    else await scanWallets(publicKey);
    return publicKey;
  }

  async function scanWallets(publicKey: string) {
    const current = generation.current;
    const wallets = await discoverWallets(publicKey);
    if (generation.current !== current || owner.current !== publicKey)
      throw new Error('Phantom account changed. Reconnect before continuing.');
    setKnownWallets(wallets);
    const first = wallets[0];
    if (first) {
      await selectWallet(publicKey, first.config);
      if (generation.current !== current || owner.current !== publicKey)
        throw new Error(
          'Phantom account changed. Reconnect before continuing.',
        );
      setWalletConfig(first.config);
      await refresh();
    }
    setNotice(
      first
        ? 'Existing wallet connected. Add your agent roles when ready.'
        : 'Open Pocket Swig to create or open your Devnet wallet, then re-scan here.',
    );
  }

  async function resumeAction(command: Desk['activity'][number]) {
    const account = await signIn();
    if (command.config) {
      await selectWallet(account, command.config);
      setWalletConfig(command.config);
      await refresh();
    }
    return finishCommand(await advanceCommand(account, command.id), account);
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
          command.kind === 'grant'
            ? 'Approve this agent role: 250 PLAY per 216,000 slots, any program within that allowance, no SOL spending or authority management.'
            : 'Approve removal of this agent role in Phantom. Your wallet stays yours.',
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
      command = await advanceCommand(
        expectedOwner,
        command.id,
        signedTransaction,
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
      await prepareAction(expectedOwner, agent, kind),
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
        reason instanceof Error &&
          reason.name === 'WalletSignMessageError' &&
          /chain id does not match|chain id mismatch/i.test(reason.message)
          ? 'Phantom rejected the sign-in network. Open Phantom → Settings → Developer Settings, enable Testnet Mode, select Solana Devnet, then connect again.'
          : reason instanceof Error && reason.message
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
    if (!(await refresh()).wallet)
      throw new Error(
        'Open your Devnet wallet in Pocket Swig, then enter its configuration address here.',
      );
    for (const agent of agents) {
      const existing = (await refresh()).agents[agent.id];
      if (existing?.state !== 'inactive') continue;
      setNotice(
        `Role ${agent.id + 1} of 3 · ${agent.name} · Approve the 250 PLAY policy in Phantom.`,
      );
      const result = await act(agent.id, 'grant', expectedOwner);
      if (result.status !== 'confirmed') throw new Error(result.message);
    }
    const current = await refresh();
    const active = current.agents.find((agent) => agent.state === 'unfunded');
    if (active) await act(active.id, 'join', expectedOwner);
    await refresh();
    setNotice(
      'Your agent roles share one wallet and one portfolio. Each has its own 250 PLAY policy limit.',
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
      const active = current.agents.filter(
        (vault) =>
          vault.state === 'ready' &&
          !vault.paused &&
          BigInt(vault.remaining ?? '0') > 0n,
      );
      if (!active.length)
        throw new Error(
          'Activate or resume an agent with remaining allowance first.',
        );
      for (const agent of active) {
        if (stop.current) break;
        setNotice(
          `Round ${round} of 6 · ${agents[agent.id]?.name} is trading from the shared wallet.`,
        );
        const result = await act(agent.id, 'trade', expectedOwner);
        if (result.status === 'rejected') throw new Error(result.message);
      }
    }
    setNotice(
      stop.current
        ? 'Paused. Trades already in progress may still finish.'
        : 'Swarm run finished. Inspect the shared portfolio and each role’s remaining allowance.',
    );
  }

  async function pauseAll() {
    stop.current = true;
    const expectedOwner = owner.current ?? desk?.owner;
    if (!expectedOwner) {
      setError('Connect Phantom before pausing agents.');
      return;
    }
    try {
      await Promise.all(
        agents.map((agent) => pauseAgent(expectedOwner, agent.id, true)),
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
    desk?.wallet?.shares !== null && desk?.wallet?.shares !== undefined;
  const totalValue =
    BigInt(desk?.wallet?.cash ?? '0') +
    (desk?.wallet?.shares ?? []).reduce(
      (value, shares, i) =>
        value + BigInt(shares) * BigInt(desk?.market.prices[i] ?? '0'),
      0n,
    );
  const pnl = totalValue - 1_000_000_000n;
  const ready = desk?.agents.some((agent) => agent.state === 'ready') ?? false;
  const allActivated =
    desk?.agents.every(
      (agent) => agent.state === 'ready' || agent.state === 'revoked',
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
                  await logout();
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
        <section className={`intro ${initialized ? 'is-live' : ''}`}>
          <div>
            <p className="eyebrow">THE SWIG AGENT WORKSHOP</p>
            <h1>
              Let your agents trade.
              <br />
              <span>You set the limits.</span>
            </h1>
            <p className="intro-copy">
              One wallet. Three policy-scoped agents.
              <br />
              One market that reacts to every trade.
            </p>
          </div>
          <div className="value-summary">
            <p className="eyebrow">
              SHARED WALLET VALUE <span>PLAY</span>
            </p>
            <div className="big-value">
              {initialized ? play(totalValue) : '—'}
            </div>
            <p
              className={
                !initialized ? 'muted' : pnl < 0n ? 'negative' : 'positive'
              }
            >
              {initialized
                ? `${pnl >= 0n ? '+' : ''}${play(pnl)} PLAY`
                : 'Connect your Swig wallet to begin'}{' '}
              <span className="muted">
                {initialized ? 'vs. the 1,000 PLAY practice grant' : ''}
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
        {desk?.owner && (
          <section
            className="wallet-connection"
            aria-label="Shared Swig wallet"
          >
            <div>
              <h3>
                {desk.wallet
                  ? 'Your shared wallet'
                  : 'Connect your Swig wallet'}
              </h3>
              <p>
                {desk.wallet
                  ? `${play(BigInt(desk.wallet.cash))} PLAY cash · one shared portfolio`
                  : 'Reuse your Devnet wallet from Pocket Swig. No new wallet is created here.'}
              </p>
              <a
                href={`https://dashboard.onswig.com/pocket/index.html?network=devnet${desk.wallet ? `&wallet=${desk.wallet.config}` : ''}`}
                target="_blank"
                rel="noreferrer"
              >
                {desk.wallet
                  ? 'Open this wallet in Pocket Swig'
                  : 'Open Pocket Swig'}{' '}
                ↗
              </a>
              {!desk.wallet && (
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => scanWallets(await signIn()))
                  }
                >
                  Re-scan wallets
                </button>
              )}
            </div>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void run(async () => {
                  const account = await signIn();
                  await selectWallet(account, walletConfig.trim());
                  await refresh();
                  setNotice(
                    'Using this existing Swig wallet. Add the agent roles when ready.',
                  );
                });
              }}
            >
              <label htmlFor="wallet-config">Swig configuration address</label>
              <div>
                <input
                  id="wallet-config"
                  list="known-wallets"
                  value={walletConfig}
                  onChange={(event) => setWalletConfig(event.target.value)}
                  placeholder={
                    desk.wallet?.config ??
                    'Paste your existing wallet configuration address'
                  }
                  required
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                />
                <datalist id="known-wallets">
                  {knownWallets.map((wallet) => (
                    <option key={wallet.config} value={wallet.config}>
                      {wallet.wallet}
                    </option>
                  ))}
                </datalist>
                <button
                  className="secondary"
                  type="submit"
                  disabled={busy || !walletConfig.trim()}
                >
                  Use wallet ↗
                </button>
              </div>
            </form>
          </section>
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
                {busy && !ready ? 'Waiting for wallet…' : 'Add 3 agent roles'}{' '}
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
            {!desk?.owner && (
              <>
                Before connecting, open Phantom → Settings → Developer Settings,
                enable Testnet Mode, and select <strong>Solana Devnet</strong>
                .{' '}
              </>
            )}
            Add three roles to your selected Swig wallet. Each agent gets its
            own policy: <strong>250 PLAY per 216,000 slots</strong> (about 24
            hours), any program within that PLAY limit, no SOL spending or
            authority management. The wallet receives 1,000 free PLAY once,
            shared by all three agents.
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
                    const holdings = BigInt(desk?.wallet?.shares?.[i] ?? '0');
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
              <span className="muted">3 roles · 1 Swig wallet</span>
            </div>
            {agents.map((agent) => {
              const role = desk?.agents[agent.id];
              const remaining = BigInt(role?.remaining ?? '0');
              const pending = desk?.activity.find(
                (item) =>
                  item.agent === agent.id &&
                  item.config === desk.wallet?.config &&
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
                      className={`agent-status ${role?.state === 'ready' && !role.paused ? 'active' : ''}`}
                    >
                      {pending
                        ? 'Pending'
                        : role?.state === 'revoked'
                          ? 'Revoked'
                          : role?.paused
                            ? 'Paused'
                            : role?.state === 'ready'
                              ? 'Active'
                              : 'Not active'}
                    </span>
                  </div>
                  <div className="agent-values">
                    <div>
                      <span>On-chain role</span>
                      <strong>
                        {role?.roleId !== null && role?.roleId !== undefined
                          ? `#${role.roleId}`
                          : '—'}
                      </strong>
                    </div>
                    <div>
                      <span>Trades from this app</span>
                      <strong>{role?.trades ?? 0}</strong>
                    </div>
                  </div>
                  <div className="allowance-label">
                    <span>
                      {role?.state === 'inactive' || !role
                        ? 'Policy allowance'
                        : 'Spending allowance'}
                    </span>
                    <strong>
                      {role?.remaining !== null && role?.remaining !== undefined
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
                            await resumeAction(pending);
                          })
                        }
                      >
                        Resume transaction ↗
                      </button>
                    ) : (
                      role?.state === 'ready' && (
                        <>
                          <button
                            disabled={busy || role.paused}
                            onClick={() =>
                              void run(async () => {
                                await act(agent.id, 'trade', await signIn());
                              })
                            }
                          >
                            Trade ↗
                          </button>
                          <button
                            disabled={busy || role.paused}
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
                                await pauseAgent(
                                  account,
                                  agent.id,
                                  !role.paused,
                                );
                                await refresh();
                              })
                            }
                          >
                            {role.paused ? 'Resume' : 'Pause'}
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
                    {pending?.status === 'sign' && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const account = await signIn();
                            const canceled = await cancelApproval(
                              account,
                              pending.id,
                            );
                            setNotice(canceled.message);
                            await refresh();
                          })
                        }
                      >
                        Cancel approval
                      </button>
                    )}
                  </div>
                  {latest?.status === 'rejected' && (
                    <p className="inline-rejection">{latest.message}</p>
                  )}
                  {role?.state === 'ready' && (
                    <details>
                      <summary>Role details</summary>
                      <p>
                        Agent key: <code>{role.publicKey}</code>
                      </p>
                      <p>
                        Any program may be called within this PLAY limit. The
                        agent cannot manage roles or spend SOL.
                      </p>
                      <a
                        href={`https://explorer.solana.com/address/${desk?.wallet?.wallet}?cluster=devnet`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        View shared wallet on Solana ↗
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
                        : item.kind === 'grant'
                          ? 'Agent role grant'
                          : 'Agent revocation'}
                    <small>{item.message}</small>
                    {item.config && item.config !== desk.wallet?.config && (
                      <small>Original wallet: {item.wallet}</small>
                    )}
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
                  {['sign', 'submit', 'confirm'].includes(item.status) && (
                    <button
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await resumeAction(item);
                        })
                      }
                    >
                      Resume original action
                    </button>
                  )}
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
