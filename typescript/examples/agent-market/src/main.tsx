import { PhantomWalletAdapter } from '@solana/wallet-adapter-phantom';
import { VersionedTransaction } from '@solana/web3.js';
import { Buffer } from 'buffer';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import { agents } from './assets';
import { configSchema, type Command, type Desk } from './contracts';
import { play } from './format';
import {
  fetchDesk,
  fetchConfig,
  logout,
  connectOwner,
  advanceCommand,
  prepareAction,
  createAppWallet,
  cancelApproval,
  selectWallet,
} from './api';
import { Portfolio, Receipts } from './portfolio';
import { DeveloperConsole } from './admin';
import './style.css';

function UserPortfolio() {
  const phantom = useMemo(() => new PhantomWalletAdapter(), []);
  const [config, setConfig] = useState<z.infer<typeof configSchema> | null>(
    null,
  );
  const [desk, setDesk] = useState<Desk | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const owner = useRef<string | null>(null);
  const generation = useRef(0);
  const working = useRef(false);
  const endingSession = useRef(Promise.resolve());

  async function refresh(signal?: AbortSignal): Promise<Desk> {
    const current = generation.current;
    const next = await fetchDesk(signal);
    if (current === generation.current && !signal?.aborted) setDesk(next);
    return next;
  }

  useEffect(() => {
    const controller = new AbortController();
    void fetchConfig(controller.signal)
      .then(setConfig)
      .catch((reason) => {
        if (!controller.signal.aborted)
          setError(
            reason instanceof Error
              ? reason.message
              : 'Could not load the app configuration.',
          );
      });
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        await refresh(controller.signal);
        if (!controller.signal.aborted) setConnectionError('');
      } catch (reason) {
        if (!controller.signal.aborted)
          setConnectionError(
            reason instanceof Error ? reason.message : 'Connection lost.',
          );
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void tick(), 3000);
    };
    void tick();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    const invalidate = () => {
      generation.current++;
      owner.current = null;
      setDesk(null);
      endingSession.current = logout().catch(() => {
        setError('Reload to end the previous session before reconnecting.');
      });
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

  async function connect(): Promise<string> {
    if (phantom.readyState !== 'Installed')
      throw new Error(
        'Install the Phantom browser extension, then reload this page.',
      );
    await endingSession.current;
    setNotice('Connect Phantom. Unlock the extension if prompted.');
    await phantom.connect();
    const publicKey = phantom.publicKey?.toBase58();
    if (!publicKey) throw new Error('Connect a Phantom account to continue.');
    if (owner.current === publicKey && desk?.owner === publicKey)
      return publicKey;
    const current = generation.current;
    const session = await connectOwner(publicKey);
    if (current !== generation.current || session.owner !== publicKey)
      throw new Error('Connected account mismatch.');
    owner.current = publicKey;
    await refresh();
    setNotice('Phantom connected.');
    return publicKey;
  }

  async function finishCommand(
    initial: Command,
    expectedOwner: string,
  ): Promise<Command> {
    let command = initial;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (owner.current !== expectedOwner)
        throw new Error(
          'Account changed. Reconnect to resume the saved action.',
        );
      if (command.status === 'confirmed' || command.status === 'rejected') {
        await refresh();
        setNotice(command.message);
        return command;
      }
      let signedTransaction: string | undefined;
      if (command.status === 'sign') {
        if (command.kind === 'create')
          throw new Error(
            'Run wallet setup again to replace the unsigned Owner-first creation.',
          );
        setNotice(
          command.kind === 'grant'
            ? `Approve ${agents[command.agent]?.name} (${command.agent + 1}/3): 250 PLAY per 216,000 slots, any program within that allowance, no SOL spending or authority management.`
            : 'Approve revocation in Phantom. Your wallet stays yours.',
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
          'Account changed. Reconnect to resume the saved action.',
        );
      command = await advanceCommand(
        expectedOwner,
        command.id,
        signedTransaction,
      );
    }
    throw new Error(
      'Devnet confirmation is taking longer. Use Resume saved action; it will reuse the original transaction.',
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
      setNotice('');
      setError(
        reason instanceof Error && /chain id.*match/i.test(reason.message)
          ? 'Set Phantom to Solana Devnet in Settings → Developer Settings → Testnet Mode, then reconnect.'
          : reason instanceof Error
            ? reason.message
            : 'The action could not complete. Resume the saved transaction.',
      );
    } finally {
      working.current = false;
      setBusy(false);
      void refresh().catch(() => {});
    }
  }

  async function activate(): Promise<void> {
    const account = await connect();
    if (!(await refresh()).applicationWallet) {
      setNotice(
        'Creating your wallet and roles. Manager signs setup; the project paymaster covers the fees.',
      );
      const creation = await finishCommand(
        await createAppWallet(account),
        account,
      );
      if (creation.status !== 'confirmed') throw new Error(creation.message);
    }
    const current = await refresh();
    const active = current.agents.find((agent) => agent.state === 'unfunded');
    if (active) {
      const joined = await finishCommand(
        await prepareAction(account, active.id, 'join'),
        account,
      );
      if (joined.status !== 'confirmed') throw new Error(joined.message);
    }
    if (!active && !current.wallet?.shares)
      throw new Error(
        'No approved agent remains to claim practice PLAY. Your wallet stays under your control.',
      );
    setNotice(
      'Your wallet is ready. Open Admin to run your first agent trade.',
    );
  }

  const pending = desk?.activity.find((item) =>
    ['sign', 'submit', 'confirm'].includes(item.status),
  );
  const needsSetup =
    !desk?.applicationWallet ||
    !desk.wallet?.shares ||
    desk.agents.some((agent) => agent.state === 'inactive');
  const walletCreated = !!desk?.applicationWallet;
  const agentsApproved =
    walletCreated && !desk?.agents.some((role) => role.state === 'inactive');
  const approvedCount =
    desk?.agents.filter((role) => role.roleId !== null).length ?? 0;
  const playClaimed = !!desk?.wallet?.shares;
  const step1 = walletCreated ? 'done' : 'active';
  const step2 = !walletCreated ? 'pending' : agentsApproved ? 'done' : 'active';
  const step3 = playClaimed ? 'done' : agentsApproved ? 'active' : 'pending';
  return (
    <div>
      <header className="topbar">
        <div className="topbar-brand">
          <a className="wordmark" href="/">
            swig <span>/ workshop</span>
          </a>
          <nav className="mode-nav" aria-label="Workspace views">
            <a href="/" aria-current="page">
              Owner
            </a>
            <a href="/admin">Admin</a>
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
          {desk?.owner && (
            <button
              className="text-button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  generation.current++;
                  owner.current = null;
                  await logout();
                  setDesk(null);
                  await phantom.disconnect();
                  await endingSession.current;
                  setNotice('');
                })
              }
            >
              Disconnect
            </button>
          )}
        </div>
      </header>
      <main className="user-page">
        {connectionError && (
          <div className="banner error" role="alert">
            Connection interrupted. {connectionError}
            <button
              className="text-button"
              onClick={() =>
                void run(async () => {
                  await refresh();
                  setConnectionError('');
                })
              }
            >
              Retry
            </button>
          </div>
        )}
        {error && (
          <div className="banner error" role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div className="banner" role="status">
            {notice}
          </div>
        )}
        {!desk?.owner ? (
          <section className="surface welcome">
            <span className="eyebrow">SWIG WORKSHOP · DEVNET</span>
            <h1>
              Your wallet. <span>Agents with a limit.</span>
            </h1>
            <p>
              Connect Phantom to create your wallet with Owner, Manager, Scout,
              Sage and Spark, then claim 1,000 PLAY. Each trading agent gets 250
              PLAY per 216,000 slots and no SOL spending.
            </p>
            <button
              className="primary"
              disabled={busy || !config?.configured}
              onClick={() => void run(activate)}
            >
              {busy ? 'Setting up your wallet…' : 'Connect Phantom ↗'}
            </button>
            <p className="small muted">
              By connecting, you accept this policy: the backend Manager can
              grant, broaden and revoke wallet roles until you revoke it. Your
              project pays the fees. Returning wallets reuse their portfolio;
              revoked roles stay revoked.
            </p>
            {config && !config.configured && (
              <p className="negative">
                Connect this app to your developer project and saved wallet
                policy through Swig MCP.
              </p>
            )}
          </section>
        ) : (
          <>
            {needsSetup && (
              <section className="surface setup" aria-live="polite">
                <span className="eyebrow">WALLET SETUP</span>
                <h2>Preparing your workshop wallet</h2>
                <p className="muted">
                  Manager installs Owner and all three agents during wallet
                  creation. Your project pays the fees; no Phantom transaction
                  approval is needed.
                </p>
                <ol className="setup-steps">
                  <li className={`setup-step ${step1}`}>
                    <span className="step-marker" aria-hidden="true">
                      {walletCreated ? '✓' : '1'}
                    </span>
                    <div>
                      <strong>Create Swig app wallet</strong>
                      <p>
                        {walletCreated
                          ? 'Wallet confirmed. Creation fees paid by your project.'
                          : busy
                            ? 'Creating, sponsoring, and confirming your wallet on Devnet…'
                            : 'Your project paymaster covers wallet creation.'}
                      </p>
                    </div>
                    <span className="step-tag">
                      {walletCreated
                        ? 'Done'
                        : busy
                          ? 'Automatic'
                          : 'Ready to resume'}
                    </span>
                  </li>
                  <li className={`setup-step ${step2}`}>
                    <span className="step-marker" aria-hidden="true">
                      {agentsApproved ? '✓' : '2'}
                    </span>
                    <div>
                      <strong>Install wallet roles</strong>
                      <p>
                        {agentsApproved
                          ? `${approvedCount} of 3 agents approved. Revoked agents stay revoked.`
                          : `Manager installs Owner, Scout, Sage and Spark during creation. Each agent gets 250 PLAY per 216,000 slots and no SOL access. ${approvedCount} of 3 approved.`}
                      </p>
                    </div>
                    <span className="step-tag">
                      {agentsApproved
                        ? 'Done'
                        : step2 === 'active' && busy
                          ? 'Automatic'
                          : 'Next'}
                    </span>
                  </li>
                  <li className={`setup-step ${step3}`}>
                    <span className="step-marker" aria-hidden="true">
                      {playClaimed ? '✓' : '3'}
                    </span>
                    <div>
                      <strong>Claim 1,000 PLAY</strong>
                      <p>
                        {playClaimed
                          ? 'Practice funds claimed for this wallet.'
                          : 'Practice funds with no real value, claimed once per wallet.'}
                      </p>
                    </div>
                    <span className="step-tag">
                      {playClaimed
                        ? 'Done'
                        : step3 === 'active' && busy
                          ? 'In progress'
                          : 'Final step'}
                    </span>
                  </li>
                </ol>
                {!busy && !pending && (
                  <div className="setup-footer">
                    <span>Continue from your last completed step.</span>
                    <button
                      className="primary"
                      onClick={() => void run(activate)}
                    >
                      Resume setup
                    </button>
                  </div>
                )}
              </section>
            )}
            {pending && (
              <div className="banner">
                <span>{pending.message}</span>
                {desk.applicationWallet &&
                (pending.kind === 'trade' || pending.kind === 'probe') ? (
                  <span className="small muted">
                    Managed in the developer console.
                  </span>
                ) : (
                  <div className="button-row">
                    <button
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          const account = await connect();
                          if (pending.kind !== 'create' && pending.config)
                            await selectWallet(account, pending.config);
                          await finishCommand(
                            pending.kind === 'create'
                              ? await createAppWallet(account)
                              : await advanceCommand(account, pending.id),
                            account,
                          );
                        })
                      }
                    >
                      Resume saved action
                    </button>
                    {pending.status === 'sign' && (
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const account = await connect();
                            await cancelApproval(account, pending.id);
                          })
                        }
                      >
                        Cancel approval
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
            {desk.applicationWallet && <Portfolio desk={desk} />}
            {desk.manager && (
              <section
                className="surface permissions"
                aria-labelledby="manager-title"
              >
                <div className="section-heading">
                  <h2 id="manager-title">Manager access</h2>
                  <span>
                    {desk.manager.roleId === null ? 'Revoked' : 'Active'}
                  </span>
                </div>
                <p>
                  Manager can grant, broaden and revoke wallet roles. It remains
                  until you revoke it. Removing Manager leaves your Owner and
                  existing agent roles in place.
                </p>
                <p className="small muted">
                  <code>
                    {desk.manager.publicKey.slice(0, 8)}…
                    {desk.manager.publicKey.slice(-8)}
                  </code>
                </p>
                <button
                  className="revoke"
                  disabled={busy || !!pending || desk.manager.roleId === null}
                  onClick={() =>
                    void run(async () => {
                      const account = await connect();
                      await finishCommand(
                        await prepareAction(account, 0, 'revoke-manager'),
                        account,
                      );
                    })
                  }
                >
                  {desk.manager.roleId === null
                    ? 'Manager revoked'
                    : 'Revoke Manager'}
                </button>
              </section>
            )}
            {desk.applicationWallet && (
              <section className="surface permissions">
                <div className="section-heading">
                  <h2>Agent permissions</h2>
                  <span>250 PLAY / 216k slots · No SOL</span>
                </div>
                <p className="small muted">
                  250 PLAY per agent / 216,000 slots · approximately 24 hours,
                  varies · 0 SOL
                </p>
                {desk.agents.map((role) => (
                  <div className="permission-row" key={role.id}>
                    <div>
                      <strong>{agents[role.id]?.name}</strong>
                      <span className="small muted">
                        {agents[role.id]?.strategy}
                      </span>
                    </div>
                    <div className="allowance">
                      <span>
                        {role.remaining === null
                          ? '—'
                          : `${play(BigInt(role.remaining))} / 250 PLAY`}
                      </span>
                      <progress
                        value={
                          role.remaining ? Number(BigInt(role.remaining)) : 0
                        }
                        max={250_000_000}
                        aria-label={`${agents[role.id]?.name} remaining allowance`}
                      />
                    </div>
                    {role.roleId !== null ? (
                      <button
                        className="revoke"
                        disabled={busy || !!pending}
                        onClick={() =>
                          void run(async () => {
                            const account = await connect();
                            await finishCommand(
                              await prepareAction(account, role.id, 'revoke'),
                              account,
                            );
                          })
                        }
                      >
                        Revoke
                      </button>
                    ) : (
                      <span className="status-tag">
                        {role.state === 'revoked' ? 'Revoked' : 'Not approved'}
                      </span>
                    )}
                  </div>
                ))}
                <p className="small muted permission-note">
                  You own this wallet. Revoking an agent updates Swig on-chain
                  and stops its future trades after confirmation.
                </p>
              </section>
            )}
            <Receipts activity={desk.activity} />
          </>
        )}
        <footer>Devnet simulation · PLAY and shares have no real value.</footer>
      </main>
    </div>
  );
}
const element = document.getElementById('root');
if (element)
  createRoot(element).render(
    window.location.pathname === '/admin' ? (
      <DeveloperConsole />
    ) : (
      <UserPortfolio />
    ),
  );
