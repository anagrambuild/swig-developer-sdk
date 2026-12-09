import { PhantomWalletAdapter } from '@solana/wallet-adapter-phantom';
import { VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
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
  challengeOwner,
  authenticateOwner,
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

  async function signIn(): Promise<string> {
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
    const challenge = await challengeOwner(publicKey);
    setNotice('Approve the Devnet sign-in message in Phantom.');
    const signature = await phantom.signMessage(
      new TextEncoder().encode(challenge.message),
    );
    if (
      current !== generation.current ||
      phantom.publicKey?.toBase58() !== publicKey
    )
      throw new Error('Phantom account changed. Reconnect before continuing.');
    const session = await authenticateOwner(bs58.encode(signature));
    if (current !== generation.current || session.owner !== publicKey)
      throw new Error('Sign-in account mismatch.');
    owner.current = publicKey;
    await refresh();
    setNotice('Connected. Your application wallet stays under your control.');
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
          'Account changed. Sign in again to resume the saved action.',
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
    const account = await signIn();
    if (!(await refresh()).applicationWallet) {
      setNotice(
        'Creating your app wallet. The project paymaster covers the fees.',
      );
      const creation = await finishCommand(
        await createAppWallet(account),
        account,
      );
      if (creation.status !== 'confirmed') throw new Error(creation.message);
    }
    for (const agent of agents) {
      if ((await refresh()).agents[agent.id]?.state !== 'inactive') continue;
      setNotice(`Approve ${agent.name} (${agent.id + 1}/3).`);
      const result = await finishCommand(
        await prepareAction(account, agent.id, 'grant'),
        account,
      );
      if (result.status !== 'confirmed') throw new Error(result.message);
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
      'Ready. Your agents share one portfolio, with a separate 250 PLAY allowance each.',
    );
  }

  const pending = desk?.activity.find((item) =>
    ['sign', 'submit', 'confirm'].includes(item.status),
  );
  const needsSetup =
    !desk?.applicationWallet ||
    !desk.wallet?.shares ||
    desk.agents.some((agent) => agent.state === 'inactive');
  return (
    <div>
      <header className="topbar">
        <a className="wordmark" href="/">
          swig <span>/ practice</span>
        </a>
        <div className="account">
          <a
            className="text-button"
            href="https://dashboard.onswig.com/mcp/market"
            target="_blank"
            rel="noreferrer"
          >
            Toybox market ↗
          </a>
          <span className="network-dot" />
          Devnet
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
            <span className="eyebrow">YOUR WALLET. YOUR PERMISSIONS.</span>
            <h1>
              A little help.
              <br />
              <span>Your money stays yours.</span>
            </h1>
            <p>
              Try a practice portfolio powered by three trading agents. You
              decide what they can spend, and you can revoke access anytime.
            </p>
            <button
              className="primary"
              disabled={busy || !config?.configured}
              onClick={() => void run(activate)}
            >
              {busy ? 'Setting up your wallet…' : 'Connect Phantom ↗'}
            </button>
            <p className="small muted">
              Connecting creates your app wallet with fees paid by the project
              paymaster. Use Phantom on Devnet. PLAY and all ten shares are
              fictional.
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
              <section className="surface setup">
                <span className="eyebrow">
                  {desk.applicationWallet
                    ? 'FINISH SETUP'
                    : 'ONE WALLET. THREE SCOPED AGENTS.'}
                </span>
                <h2>
                  {desk.applicationWallet
                    ? 'Approve your agents'
                    : 'Set up your practice wallet'}
                </h2>
                <p>
                  Your saved policy gives Scout, Sage and Spark up to{' '}
                  <strong>250 PLAY each per 216,000 slots</strong> (roughly a
                  day). You keep full control.
                </p>
                <p className="small muted">
                  Any-program access within the PLAY limit. No SOL spending or
                  authority management. One shared allocation of 1,000 practice
                  PLAY.
                </p>
                <div className="setup-footer">
                  <span>
                    Policy <strong>{config?.policyName}</strong>
                  </span>
                  <button
                    className="primary"
                    disabled={busy || !!pending}
                    onClick={() => void run(activate)}
                  >
                    {busy
                      ? 'Waiting for confirmation…'
                      : desk.applicationWallet
                        ? 'Continue setup'
                        : 'Retry setup'}
                  </button>
                </div>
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
                          const account = await signIn();
                          if (pending.kind !== 'create' && pending.config)
                            await selectWallet(account, pending.config);
                          await finishCommand(
                            await advanceCommand(account, pending.id),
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
                            const account = await signIn();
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
            {desk.applicationWallet && (
              <section className="surface permissions">
                <div className="section-heading">
                  <h2>Agent permissions</h2>
                  <span>You’re in control</span>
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
                            const account = await signIn();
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
                  Agents can call any program within their PLAY allowance. They
                  cannot spend your SOL or manage wallet access.
                </p>
              </section>
            )}
            <Receipts activity={desk.activity} />
          </>
        )}
        <footer>
          Devnet practice · Fictional PLAY and shares · Powered by Swig
        </footer>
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
