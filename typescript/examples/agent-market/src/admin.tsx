import { useEffect, useRef, useState } from 'react';
import { agents } from './assets';
import { type Command, type Desk } from './contracts';
import {
  advanceDeveloperTrade,
  fetchDeveloperDesk,
  fetchDeveloperWallets,
  trade,
} from './api';
import { Receipts } from './portfolio';
import { play } from './format';

export function DeveloperConsole() {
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
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const list = await fetchDeveloperWallets(controller.signal);
        if (!controller.signal.aborted) {
          setWallets(list);
          setLostConnection(false);
          setSelected((previous) =>
            list.some((wallet) => wallet.owner === previous)
              ? previous
              : (list[0]?.owner ?? ''),
          );
        }
      } catch (reason) {
        if (!controller.signal.aborted) {
          setLostConnection(true);
          setError(
            reason instanceof Error
              ? reason.message
              : 'Developer console unavailable.',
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
  }, [reload]);

  useEffect(() => {
    setDesk(null);
    if (!selected) return;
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
  }, [selected, reload]);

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

  const roleStatusLabel = role?.paused
    ? 'Stopped'
    : role?.state === 'unfunded'
      ? 'Claim PLAY'
      : role?.state === 'ready'
        ? 'Active'
        : role?.state === 'revoked'
          ? 'Revoked'
          : 'Awaiting approval';

  const roleStatusClass =
    role?.state === 'ready' && !role.paused
      ? 'status-pill ready'
      : role?.state === 'revoked'
        ? 'status-pill revoked'
        : 'status-pill';

  return (
    <div>
      <header className="topbar">
        <div className="topbar-brand">
          <a className="wordmark" href="/">
            swig <span>/ workshop</span>
          </a>
          <nav className="mode-nav" aria-label="Workspace views">
            <a href="/">Owner</a>
            <a href="/admin" aria-current="page">
              Admin
            </a>
          </nav>
        </div>
        <div className="account">
          <a
            className="text-button"
            href="https://dashboard.onswig.com/mcp/market"
            target="_blank"
            rel="noreferrer"
          >
            Toybox market ↗
          </a>
          <span className="network-pill">
            <span className="network-dot" aria-hidden="true" />
            Devnet
          </span>
        </div>
      </header>

      <main className="admin-page">
        <div className="page-heading">
          <span className="eyebrow">ADMIN CONSOLE</span>
          <h1>Run agent trades</h1>
          <p>
            Pick an authorized wallet and an agent. Each click runs one trade in
            the shared Devnet market.
          </p>
        </div>

        {error && (
          <div className="banner error" role="alert">
            <span>{error}</span>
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
              {wallets.length ? 'Select a wallet' : 'No authorized wallets yet'}
            </option>
            {wallets.map((wallet) => (
              <option key={wallet.owner} value={wallet.owner}>
                {wallet.wallet.slice(0, 8)}…{wallet.wallet.slice(-6)} · owner{' '}
                {wallet.owner.slice(0, 4)}…{wallet.owner.slice(-4)}
              </option>
            ))}
          </select>

          {desk && (
            <p className="wallet-summary">
              <strong>{play(BigInt(desk.wallet?.cash ?? '0'))} PLAY</strong>
              <span>{active} of 3 agents approved</span>
              <a href="/">Manage permissions →</a>
            </p>
          )}

          {!wallets.length && (
            <p className="empty-copy">
              Connect Phantom in the Owner view to open your wallet and approve
              agents first.{' '}
              <a href="/" className="text-button">
                Open Owner view →
              </a>
            </p>
          )}
        </section>

        {desk && (
          <>
            <section className="surface execution">
              <div className="section-heading">
                <h2>Choose an agent</h2>
                <span>Manual · 1 click = 1 trade</span>
              </div>

              <div
                className="agent-picker"
                role="group"
                aria-label="Trading agent"
              >
                {agents.map((item) => {
                  const itemRole = desk.agents.find((r) => r.id === item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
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
                      <div className="agent-choice-head">
                        <strong>{item.name}</strong>
                        {itemRole?.state === 'revoked' && (
                          <span className="agent-flag">Revoked</span>
                        )}
                        {itemRole?.paused && itemRole.state !== 'revoked' && (
                          <span className="agent-flag">Stopped</span>
                        )}
                      </div>
                      <span>{item.strategy}</span>
                    </button>
                  );
                })}
              </div>

              <div className="execution-meta">
                <span>
                  {role?.roleId === null
                    ? 'No active role'
                    : `Role #${role?.roleId}`}
                </span>
                {role?.publicKey && (
                  <code>
                    {role.publicKey.slice(0, 6)}…{role.publicKey.slice(-5)}
                  </code>
                )}
                <span className={roleStatusClass}>{roleStatusLabel}</span>
              </div>

              <div className="budget">
                <div className="budget-header">
                  <span>Remaining allowance</span>
                  <strong>
                    {role?.remaining === null || role?.remaining === undefined
                      ? '—'
                      : play(BigInt(role.remaining))}{' '}
                    <small>/ 250 PLAY</small>
                  </strong>
                </div>
                <progress
                  value={role?.remaining ? Number(BigInt(role.remaining)) : 0}
                  max={250_000_000}
                  aria-label="Selected agent remaining allowance"
                />
              </div>

              <div className="trade-actions">
                <button
                  type="button"
                  className="primary trade-button"
                  disabled={disabled}
                  onClick={() =>
                    void run(async () => {
                      await finish(await trade(selected, agent, 'trade'));
                    })
                  }
                >
                  {busy ? 'Trading…' : 'Trade once'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={disabled}
                  onClick={() =>
                    void run(async () => {
                      await finish(await trade(selected, agent, 'probe'));
                    })
                  }
                >
                  Test &gt;250 limit
                </button>
              </div>

              <p className="small muted">
                Signed by this agent’s backend key with no Phantom prompt. Swig
                enforces the 250 PLAY limit on-chain—use Test &gt;250 limit to
                watch an oversized order fail.
              </p>

              {role?.state === 'revoked' && (
                <p className="banner warning">
                  Revoked by the wallet owner on-chain. This agent can no longer
                  trade.
                </p>
              )}

              {role?.paused && (
                <p className="banner error">
                  Trading stopped after an unexpected limit-check result.
                </p>
              )}

              {notice && (
                <div className="banner" role="status" aria-live="polite">
                  {notice}
                </div>
              )}

              {pending && (
                <div className="banner warning" role="status">
                  <span>{pending.message}</span>
                  {pending.kind === 'trade' || pending.kind === 'probe' ? (
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await finish(
                            await advanceDeveloperTrade(selected, pending.id),
                          );
                        })
                      }
                    >
                      Resume saved trade
                    </button>
                  ) : (
                    <span className="small muted">
                      Finish this owner action in the{' '}
                      <a href="/" className="text-button">
                        Owner view →
                      </a>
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

        <footer>
          Devnet simulation · The owner holds the wallet; each agent holds a
          scoped Swig role.
        </footer>
      </main>
    </div>
  );
}
