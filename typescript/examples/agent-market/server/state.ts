import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

export const selectedWalletSchema = z.object({
  wallet: z.string(),
  config: z.string(),
});
export type SelectedWallet = z.infer<typeof selectedWalletSchema>;

// Public directory for /admin. Balances, roles and one-time claims come from Devnet.
export const appWalletSchema = selectedWalletSchema.extend({
  owner: z.string(),
  creationId: z.string().uuid(),
  managerKey: z.string().optional(),
});
export type AppWallet = z.infer<typeof appWalletSchema>;

// Older installations wrote a full template. Read its original Manager key, if any.
const storedWallet = appWalletSchema
  .extend({
    setup: z
      .object({
        template: z.object({
          initialRole: z.object({ id: z.string(), name: z.string() }),
        }),
        authorities: z.array(
          z.object({
            roleTemplateId: z.string(),
            authority: z.object({
              ed25519: z.object({ publicKey: z.string() }),
            }),
          }),
        ),
      })
      .optional(),
  })
  .transform(({ setup, ...wallet }) => {
    const initial = setup?.template.initialRole;
    return {
      ...wallet,
      managerKey:
        wallet.managerKey ??
        (initial?.name === 'Manager'
          ? setup?.authorities.find(
              (role) => role.roleTemplateId === initial.id,
            )?.authority.ed25519.publicKey
          : undefined),
    };
  });

export class DemoState {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA temp_store=MEMORY;
      CREATE TEMP TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (owner TEXT NOT NULL, agent INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner, agent));
      CREATE TABLE IF NOT EXISTS selected_wallets (owner TEXT PRIMARY KEY, wallet TEXT NOT NULL, config TEXT NOT NULL);
      CREATE TEMP TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, owner TEXT NOT NULL, agent INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_wallets (owner TEXT PRIMARY KEY, data TEXT NOT NULL);
    `);
  }

  // This loopback workshop session selects a public portfolio. It is not proof
  // of ownership; every owner authority change still needs its transaction signature.
  connect(owner: string): { token: string; owner: string } {
    const token = randomBytes(32).toString('hex');
    this.db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
    this.db
      .prepare('INSERT INTO sessions VALUES (?, ?, ?)')
      .run(
        createHash('sha256').update(token).digest('hex'),
        owner,
        Date.now() + 3_600_000,
      );
    return { token, owner };
  }

  sessionOwner(token: string): string | null {
    const result = z
      .object({ owner: z.string() })
      .safeParse(
        this.db
          .prepare('SELECT owner FROM sessions WHERE id = ? AND expires > ?')
          .get(createHash('sha256').update(token).digest('hex'), Date.now()),
      );
    return result.success ? result.data.owner : null;
  }

  logout(token: string): void {
    this.db
      .prepare('DELETE FROM sessions WHERE id = ?')
      .run(createHash('sha256').update(token).digest('hex'));
  }

  selectedWallet(owner: string): SelectedWallet | null {
    const row = this.db
      .prepare('SELECT wallet, config FROM selected_wallets WHERE owner = ?')
      .get(owner);
    return row ? selectedWalletSchema.parse(row) : null;
  }

  selectWallet(owner: string, wallet: SelectedWallet): void {
    this.db
      .prepare(
        'INSERT INTO selected_wallets VALUES (?, ?, ?) ON CONFLICT(owner) DO UPDATE SET wallet = excluded.wallet, config = excluded.config',
      )
      .run(owner, wallet.wallet, wallet.config);
  }

  knownWallets(owner: string): SelectedWallet[] {
    // Earlier workshop versions created separate wallets. Preserve those accounts
    // and offer them for reuse; never resume their abandoned creation/grant flows.
    return this.db
      .prepare('SELECT data FROM attempts WHERE owner = ? ORDER BY agent')
      .all(owner)
      .map((row) => {
        const attempt = z
          .object({ walletAddress: z.string(), swigConfigAddress: z.string() })
          .parse(JSON.parse(z.string().parse(row.data)));
        return {
          wallet: attempt.walletAddress,
          config: attempt.swigConfigAddress,
        };
      });
  }

  appWallet(owner: string): AppWallet | null {
    const row = this.db
      .prepare('SELECT data FROM app_wallets WHERE owner = ?')
      .get(owner);
    return row
      ? storedWallet.parse(JSON.parse(z.string().parse(row.data)))
      : null;
  }

  saveAppWallet(wallet: AppWallet): void {
    this.db
      .prepare(
        'INSERT INTO app_wallets VALUES (?, ?) ON CONFLICT(owner) DO UPDATE SET data = excluded.data',
      )
      .run(wallet.owner, JSON.stringify(appWalletSchema.parse(wallet)));
  }

  appWallets(): AppWallet[] {
    return this.db
      .prepare('SELECT data FROM app_wallets ORDER BY rowid DESC LIMIT 100')
      .all()
      .map((row) => storedWallet.parse(JSON.parse(z.string().parse(row.data))));
  }
}
