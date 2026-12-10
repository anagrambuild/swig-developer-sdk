import { agents, assets } from './assets';
import { type Desk } from './contracts';
import { percent, play } from './format';

export function Portfolio({ desk }: { desk: Desk }) {
  const initialized = !!desk.wallet?.shares;
  const cash = BigInt(desk.wallet?.cash ?? '0');
  const total =
    cash +
    (desk.wallet?.shares ?? []).reduce(
      (sum, quantity, i) =>
        sum + BigInt(quantity) * BigInt(desk.market.prices[i] ?? '0'),
      0n,
    );
  const pnl = total - 1_000_000_000n;
  return (
    <>
      <section className="portfolio-hero" aria-label="Portfolio summary">
        <div className="hero-caption">
          <span className="eyebrow">YOUR PORTFOLIO</span>
          <span className="simulation-tag">
            Devnet simulation · No real value
          </span>
        </div>
        <div className="hero-values">
          <div>
            <h1>
              {initialized ? play(total) : '—'} <span>PLAY</span>
            </h1>
            <p className={initialized && pnl < 0n ? 'negative' : 'positive'}>
              {initialized
                ? `${pnl >= 0n ? '+' : ''}${play(pnl)} PLAY`
                : 'Your portfolio starts after setup'}{' '}
              <span className="muted">
                {initialized ? 'since starting' : ''}
              </span>
            </p>
          </div>
          <div className="cash">
            <span>Available cash</span>
            <strong>
              {play(cash)} <small>PLAY</small>
            </strong>
          </div>
        </div>
        {desk.wallet && (
          <a
            className="wallet-label"
            href={`https://explorer.solana.com/address/${desk.wallet.config}?cluster=devnet`}
            target="_blank"
            rel="noreferrer"
          >
            App wallet{' '}
            <code>
              {desk.wallet.wallet.slice(0, 6)}…{desk.wallet.wallet.slice(-5)}
            </code>{' '}
            ↗
          </a>
        )}
        <a href="/admin" className="text-button portfolio-admin">
          Open Admin to trade →
        </a>
      </section>
      <section className="surface holdings" aria-labelledby="holdings-title">
        <div className="section-heading">
          <h2 id="holdings-title">Positions</h2>
          <span>Shared Devnet prices</span>
        </div>
        {initialized &&
          desk.wallet?.shares?.every((quantity) => BigInt(quantity) === 0n) && (
            <p className="empty-copy">
              No shares held yet. Open Admin to run your first agent trade.
            </p>
          )}
        <table>
          <thead>
            <tr>
              <th>Asset</th>
              <th>Price</th>
              <th>Last move</th>
              <th>Shares</th>
              <th>Value</th>
            </tr>
          </thead>
          <tbody>
            {assets.map((asset, i) => {
              const price = BigInt(desk.market.prices[i] ?? '0');
              const previous = BigInt(desk.market.previous[i] ?? '0');
              const quantity = BigInt(desk.wallet?.shares?.[i] ?? '0');
              return (
                <tr key={asset.symbol}>
                  <td>
                    <strong>{asset.symbol}</strong>
                    <span className="asset-theme">{asset.theme}</span>
                  </td>
                  <td>{play(price)}</td>
                  <td className={price >= previous ? 'positive' : 'negative'}>
                    {percent(price, previous)}
                  </td>
                  <td>{String(quantity)}</td>
                  <td>{play(price * quantity)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="table-note">
          Prices in PLAY. Each trade moves the shared practice market.
        </p>
      </section>
    </>
  );
}

export function Receipts({ activity }: { activity: Desk['activity'] }) {
  return (
    <section className="surface receipts">
      <div className="section-heading">
        <h2>Recent receipts</h2>
        <span>Devnet</span>
      </div>
      {activity.length ? (
        <ol>
          {activity.slice(0, 8).map((item) => (
            <li key={item.id}>
              <div>
                <strong>
                  {item.kind === 'create'
                    ? 'Wallet creation'
                    : item.kind === 'revoke-manager'
                      ? 'Manager'
                      : agents[item.agent]?.name}
                </strong>
                <span>
                  {item.order
                    ? `${item.order.buy ? 'Buy' : 'Sell'} ${item.order.quantity} ${assets[item.order.asset]?.symbol ?? 'share'}`
                    : item.kind === 'probe'
                      ? 'Allowance test'
                      : item.kind === 'join'
                        ? item.status === 'confirmed'
                          ? 'Claimed 1,000 PLAY'
                          : 'Claim PLAY'
                        : item.kind === 'grant'
                          ? item.status === 'confirmed'
                            ? 'Role approved'
                            : 'Approve role'
                          : item.kind === 'revoke' ||
                              item.kind === 'revoke-manager'
                            ? item.status === 'confirmed'
                              ? 'Role revoked'
                              : 'Revoke role'
                            : 'Create wallet'}
                </span>
              </div>
              <div className="receipt-result">
                <span
                  className={
                    item.status === 'rejected'
                      ? 'negative'
                      : item.status === 'confirmed'
                        ? 'positive'
                        : 'muted'
                  }
                >
                  {item.limitRejected
                    ? 'Rejected in simulation'
                    : item.status === 'confirmed'
                      ? 'Confirmed'
                      : item.status === 'rejected'
                        ? 'Rejected'
                        : 'Pending'}
                </span>
                {item.limitRejected && (
                  <span className="small muted">
                    Exceeds 250 PLAY · not broadcast
                  </span>
                )}
                {item.signature && (
                  <a
                    href={`https://explorer.solana.com/tx/${item.signature}?cluster=devnet`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    View transaction ↗
                  </a>
                )}
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <p className="empty-copy">
          Your first confirmed action will appear here.
        </p>
      )}
    </section>
  );
}
