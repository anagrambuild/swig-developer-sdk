import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { verifyEd25519 } from './security';

export const selectedWalletSchema = z.object({
  wallet: z.string(),
  config: z.string(),
});
export type SelectedWallet = z.infer<typeof selectedWalletSchema>;

const roleSnapshot = z.object({
  id: z.string(),
  name: z.string(),
  keySource: z.literal('atCreation'),
  permissions: z.array(
    z.discriminatedUnion('type', [
      z.object({ type: z.literal('all') }),
      z.object({ type: z.literal('programAll') }),
      z.object({
        type: z.literal('tokenRecurringLimit'),
        mint: z.string(),
        recurringAmount: z.string(),
        window: z.string(),
      }),
    ]),
  ),
});
export const appWalletSchema = selectedWalletSchema.extend({
  owner: z.string(),
  creationId: z.string().uuid(),
  setup: z.object({
    template: z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      initialRole: roleSnapshot,
      additionalRoles: z.array(roleSnapshot).length(3),
    }),
    authorities: z
      .array(
        z.object({
          roleTemplateId: z.string(),
          authority: z.object({ ed25519: z.object({ publicKey: z.string() }) }),
        }),
      )
      .length(4),
  }),
});
export type AppWallet = z.infer<typeof appWalletSchema>;

export class DemoState {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, owner TEXT NOT NULL, message TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (owner TEXT NOT NULL, agent INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner, agent));
      CREATE TABLE IF NOT EXISTS selected_wallets (owner TEXT PRIMARY KEY, wallet TEXT NOT NULL, config TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, owner TEXT NOT NULL, agent INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_wallets (owner TEXT PRIMARY KEY, data TEXT NOT NULL);
    `);
    // Bind old durable transactions to the wallet they were originally prepared
    // for. Keep their exact transaction bytes, status and idempotency key intact.
    this.db.exec(`UPDATE commands SET data = json_set(data,
      '$.wallet', (SELECT json_extract(attempts.data, '$.walletAddress') FROM attempts WHERE attempts.owner = commands.owner AND attempts.agent = commands.agent),
      '$.config', (SELECT json_extract(attempts.data, '$.swigConfigAddress') FROM attempts WHERE attempts.owner = commands.owner AND attempts.agent = commands.agent))
      WHERE json_extract(data, '$.wallet') IS NULL AND json_extract(data, '$.config') IS NULL
      AND EXISTS (SELECT 1 FROM attempts WHERE attempts.owner = commands.owner AND attempts.agent = commands.agent
        AND json_extract(attempts.data, '$.walletAddress') IS NOT NULL AND json_extract(attempts.data, '$.swigConfigAddress') IS NOT NULL)`);
  }

  issueChallenge(
    owner: string,
    origin: string,
  ): { id: string; message: string } {
    this.db.prepare('DELETE FROM challenges WHERE expires < ?').run(Date.now());
    const id = randomBytes(32).toString('hex');
    const message = `${new URL(origin).host} wants you to sign in with your Solana account:\n${owner}\n\nSign in to your Devnet practice desk. Each of three agents can spend up to 250 PLAY per 216000-slot window (about 24 hours). PLAY and shares are fictional. No SOL spending allowance is granted.\n\nURI: ${origin}\nVersion: 1\nChain ID: solana:devnet\nNonce: ${id}\nIssued At: ${new Date().toISOString()}`;
    this.db
      .prepare('INSERT INTO challenges VALUES (?, ?, ?, ?)')
      .run(id, owner, message, Date.now() + 300_000);
    return { id, message };
  }

  authenticate(
    id: string,
    signature: Uint8Array,
  ): { token: string; owner: string } {
    // DELETE RETURNING consumes even a rejected proof; the next attempt needs a fresh challenge.
    const row = z
      .object({ owner: z.string(), message: z.string(), expires: z.number() })
      .safeParse(
        this.db
          .prepare(
            'DELETE FROM challenges WHERE id = ? RETURNING owner, message, expires',
          )
          .get(id),
      );
    if (
      !row.success ||
      row.data.expires < Date.now() ||
      !verifyEd25519(row.data.owner, Buffer.from(row.data.message), signature)
    ) {
      throw new Error(
        'Login proof is invalid, expired or already used. Connect Phantom again.',
      );
    }
    const token = randomBytes(32).toString('hex');
    this.db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
    this.db
      .prepare('INSERT INTO sessions VALUES (?, ?, ?)')
      .run(
        createHash('sha256').update(token).digest('hex'),
        row.data.owner,
        Date.now() + 3_600_000,
      );
    return { token, owner: row.data.owner };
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
      ? appWalletSchema.parse(JSON.parse(z.string().parse(row.data)))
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
      .map((row) =>
        appWalletSchema.parse(JSON.parse(z.string().parse(row.data))),
      );
  }
}
