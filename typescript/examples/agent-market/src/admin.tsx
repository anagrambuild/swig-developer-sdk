import { useEffect, useRef, useState } from 'react';
import { agents } from './assets';
import { type Command, type Desk } from './contracts';
import {
  advanceDeveloperTrade,
  fetchDeveloperDesk,
  fetchDeveloperWallets,
  loginDeveloper,
  logoutDeveloper,
  RequestError,
  trade,
} from './api';
import { Receipts } from './portfolio';
import { play } from './format';

export function DeveloperConsole() {
  const [authenticated, setAuthenticated] = useState(false);
  const [wallets, setWallets] = useState<
    Awaited<ReturnType<typeof fetchDeveloperWallets>>
  >([]);
  const [selected, setSelected] = useState('');
  const [desk, setDesk] = useState<Desk | null>(null);
  const [agent, setAgent] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [lostConnection, setLostConnection] = useState(false);
  const [reload, setReload] = useState(0);
  const working = useRef(false);
  const currentOwner = useRef('');
  currentOwner.current = selected;

  useEffect(() => {
    const token = new URLSearchParams(window.location.hash.slice(1)).get(
      'login',
    );
    if (window.location.hash) window.history.replaceState(null, '', '/admin');
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const list = await fetchDeveloperWallets(controller.signal);
        if (!controller.signal.aborted) {
          setWallets(list);
          setAuthenticated(true);
          setLostConnection(false);
          setSelected((previous) =>
            list.some((wallet) => wallet.owner === previous)
              ? previous
              : (list[0]?.owner ?? ''),
          );
        }
      } catch (reason) {
        if (!controller.signal.aborted) {
          if (reason instanceof RequestError && reason.status === 401) {
            setAuthenticated(false);
            setDesk(null);
          } else {
            setLostConnection(true);
            setError(
              reason instanceof Error
                ? reason.message
                : 'Developer console unavailable.',
            );
          }
        }
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void tick(), 3000);
    };
    void (async () => {
      if (token)
        try {
          await loginDeveloper(token);
        } catch (reason) {
          if (!controller.signal.aborted)
            setError(
              reason instanceof Error
                ? reason.message
                : 'Developer sign-in failed.',
            );
        }
      if (!controller.signal.aborted) await tick();
    })();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [reload]);

  useEffect(() => {
    setDesk(null);
    if (!selected || !authenticated) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const next = await fetchDeveloperDesk(selected, controller.signal);
        if (!controller.signal.aborted && currentOwner.current === selected) {
          setDesk(next);
          setLostConnection(false);
        }
      } catch (reason) {
        if (!controller.signal.aborted) {
          setLostConnection(true);
          setError(
            reason instanceof Error
              ? reason.message
              : 'Could not load this wallet.',
          );
        }
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void tick(), 3000);
    };
    void tick();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [selected, authenticated, reload]);

  async function finish(command: Command): Promise<void> {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (currentOwner.current !== command.owner)
        throw new Error(
          'The selected wallet changed. Resume the original receipt.',
        );
      setNotice(command.message);
      if (command.status === 'confirmed' || command.status === 'rejected') {
        setDesk(await fetchDeveloperDesk(command.owner));
        return;
      }
      if (command.status === 'sign')
        throw new Error('Owner approval belongs in the user app.');
      await new Promise((resolve) => setTimeout(resolve, 900));
      command = await advanceDeveloperTrade(command.owner, command.id);
    }
    throw new Error(
      'Confirmation is taking longer. Resume the saved trade; do not start a replacement.',
    );
  }

  async function run(action: () => Promise<void>): Promise<void> {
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
          : 'The action could not complete. Resume its saved receipt.',
      );
    } finally {
      working.current = false;
      setBusy(false);
      if (currentOwner.current)
        void fetchDeveloperDesk(currentOwner.current)
          .then((next) => {
            if (next.owner === currentOwner.current) setDesk(next);
          })
          .catch(() => setLostConnection(true));
    }
  }
  const role = desk?.agents[agent];
  const pending = desk?.activity.find((item) =>
    ['sign', 'submit', 'confirm'].includes(item.status),
  );
  const disabled =
    busy ||
    lostConnection ||
    !!pending ||
    role?.state !== 'ready' ||
    role.paused;
  const active =
    desk?.agents.filter((item) => item.roleId !== null).length ?? 0;

  return (
    <div>
      <header className="topbar">
        <a className="wordmark" href="/admin">
          swig <span>/ practice · admin</span>
        </a>
        <div className="account">
          <span className="network-dot" />
          Devnet
          {authenticated && (
            <button
              className="text-button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await logoutDeveloper();
                  setAuthenticated(false);
                  setDesk(null);
                  setSelected('');
                  setNotice('');
                })
              }
            >
              Sign out
            </button>
          )}
        </div>
      </header>
      <main className="admin-page">
        <div className="page-heading">
          <span className="eyebrow">DEVELOPER CONSOLE</span>
          <h1>A trade. A change.</h1>
          <p>
            Act on your user’s behalf, inside the permissions they approved.
          </p>
        </div>
        {error && (
          <div className="banner error" role="alert">
            {error}
            {lostConnection && (
              <button
                className="text-button"
                onClick={() => {
                  setError('');
                  setReload((value) => value + 1);
                }}
              >
                Retry
              </button>
            )}
          </div>
        )}
        {!authenticated ? (
          <section className="surface welcome admin-login">
            <h2>Developer access</h2>
            <p>
              Open the private developer launcher on this computer to manage
              your app’s trades.
            </p>
            <code className="launch-command">npm run admin</code>
            <p className="small muted">
              Run it from the app directory while the server is running. User
              sign-in does not grant developer access.
            </p>
          </section>
        ) : (
          <>
            <section className="surface wallet-picker">
              <label htmlFor="wallet">Authorized app wallet</label>
              <select
                id="wallet"
                disabled={busy || !wallets.length}
                value={selected}
                onChange={(event) => {
                  setSelected(event.target.value);
                  setNotice('');
                  setError('');
                }}
              >
                <option value="" disabled>
                  {wallets.length
                    ? 'Select a wallet'
                    : 'Waiting for your first user'}
                </option>
                {wallets.map((wallet) => (
                  <option key={wallet.owner} value={wallet.owner}>
                    {wallet.wallet.slice(0, 8)}…{wallet.wallet.slice(-6)} ·
                    owner {wallet.owner.slice(0, 4)}…{wallet.owner.slice(-4)}
                  </option>
                ))}
              </select>
              {desk && (
                <p className="wallet-summary">
                  <strong>{play(BigInt(desk.wallet?.cash ?? '0'))} PLAY</strong>
                  <span>{active}/3 roles active</span>
                  <a href="/" target="_blank" rel="noreferrer">
                    Open user view ↗
                  </a>
                </p>
              )}
              {!wallets.length && (
                <p className="small muted">
                  Create a wallet and approve the agents in the user app first.{' '}
                  <a href="/" target="_blank" rel="noreferrer">
                    Open user view ↗
                  </a>
                </p>
              )}
            </section>
            {desk && (
              <>
                <section className="surface execution">
                  <div className="section-heading">
                    <h2>Choose an agent</h2>
                    <span>One click. One trade.</span>
                  </div>
                  <div
                    className="agent-picker"
                    role="group"
                    aria-label="Trading agent"
                  >
                    {agents.map((item) => (
                      <button
                        key={item.id}
                        className={
                          agent === item.id
                            ? 'agent-choice selected'
                            : 'agent-choice'
                        }
                        aria-pressed={agent === item.id}
                        disabled={busy}
                        onClick={() => {
                          setAgent(item.id);
                          setNotice('');
                        }}
                      >
                        <strong>{item.name}</strong>
                        <span>{item.strategy}</span>
                        {desk.agents.find((role) => role.id === item.id)
                          ?.state === 'revoked' && (
                          <span className="muted">Revoked</span>
                        )}
                      </button>
                    ))}
                  </div>
                  <div className="execution-meta">
                    <span>
                      {role?.roleId === null
                        ? 'No active role'
                        : `Role #${role?.roleId}`}
                    </span>
                    <code>
                      {role?.publicKey.slice(0, 6)}…{role?.publicKey.slice(-5)}
                    </code>
                    <span className="status-tag">
                      {role?.state === 'ready'
                        ? 'Active'
                        : role?.state === 'revoked'
                          ? 'Revoked'
                          : 'Awaiting user setup'}
                    </span>
                  </div>
                  <div className="budget">
                    <span>Remaining allowance</span>
                    <strong>
                      {role?.remaining ? play(BigInt(role.remaining)) : '0.00'}{' '}
                      <small>/ 250 PLAY</small>
                    </strong>
                    <progress
                      value={
                        role?.remaining ? Number(BigInt(role.remaining)) : 0
                      }
                      max={250_000_000}
                      aria-label="Selected agent remaining allowance"
                    />
                  </div>
                  <div className="trade-actions">
                    <button
                      className="primary trade-button"
                      disabled={disabled}
                      onClick={() =>
                        void run(async () => {
                          await finish(await trade(selected, agent, 'trade'));
                        })
                      }
                    >
                      {busy ? 'Processing…' : 'Trade'}
                    </button>
                    <button
                      className="secondary"
                      disabled={disabled}
                      onClick={() =>
                        void run(async () => {
                          await finish(await trade(selected, agent, 'probe'));
                        })
                      }
                    >
                      Test limit &gt;250
                    </button>
                  </div>
                  <p className="small muted">
                    The backend chooses the order and signs with this agent’s
                    key. Swig enforces the allowance. No user signature is
                    needed for an approved trade.
                  </p>
                  {role?.state === 'revoked' && (
                    <p className="banner">
                      Revoked by the user on-chain. This agent cannot trade.
                    </p>
                  )}
                  {role?.paused && (
                    <p className="banner error">
                      This agent is stopped for policy review.
                    </p>
                  )}
                  {notice && (
                    <div className="banner" role="status">
                      {notice}
                    </div>
                  )}
                  {pending && (
                    <div className="banner">
                      <span>{pending.message}</span>
                      {pending.kind === 'trade' || pending.kind === 'probe' ? (
                        <button
                          className="secondary"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              await finish(
                                await advanceDeveloperTrade(
                                  selected,
                                  pending.id,
                                ),
                              );
                            })
                          }
                        >
                          Resume saved trade
                        </button>
                      ) : (
                        <span className="small muted">
                          Finish this owner action in the user app.
                        </span>
                      )}
                    </div>
                  )}
                </section>
                <Receipts
                  activity={desk.activity.filter(
                    (item) => item.kind === 'trade' || item.kind === 'probe',
                  )}
                />
              </>
            )}
          </>
        )}
        <footer>
          Devnet practice · The user owns the wallet. The developer holds a
          scoped role.
        </footer>
      </main>
    </div>
  );
}
