import { z } from 'zod';
import type { DemoState } from './state';

export const commandSchema = z.object({
  id: z.string().uuid(),
  owner: z.string(),
  agent: z.number().int().min(0).max(2),
  kind: z.enum([
    'create',
    'grant',
    'join',
    'trade',
    'probe',
    'revoke',
    'revoke-manager',
  ]),
  wallet: z.string().optional(),
  config: z.string().optional(),
  status: z.enum(['sign', 'submit', 'confirm', 'confirmed', 'rejected']),
  transaction: z.string(),
  signature: z.string().optional(),
  confirmedSlot: z.number().int().nonnegative().optional(),
  lastValidBlockHeight: z.number().int().positive().optional(),
  message: z.string(),
  limitRejected: z.boolean().optional(),
  createdAt: z.number(),
  order: z
    .object({
      asset: z.number(),
      buy: z.boolean(),
      quantity: z.string(),
      limit: z.string(),
      nonce: z.string(),
    })
    .optional(),
});
export type Command = z.infer<typeof commandSchema>;

export function agentHistory(
  state: DemoState,
  owner: string,
  config: string,
  agent: number,
) {
  const row = state.db
    .prepare(
      `SELECT
    count(CASE WHEN json_extract(data, '$.kind') = 'trade' THEN 1 END) AS trades,
    count(CASE WHEN json_extract(data, '$.kind') IN ('grant', 'revoke') THEN 1 END) AS roleChanges
    FROM commands WHERE owner = ? AND agent = ? AND json_extract(data, '$.config') = ?
    AND json_extract(data, '$.status') = 'confirmed'`,
    )
    .get(owner, agent, config);
  return {
    trades: Number(row?.trades ?? 0),
    previouslyGranted: Number(row?.roleChanges ?? 0) > 0,
  };
}

export function confirmedSlot(
  state: DemoState,
  owner: string,
  config: string,
): number {
  const row = state.db
    .prepare(
      `SELECT max(json_extract(data, '$.confirmedSlot')) AS slot
    FROM commands WHERE owner = ? AND json_extract(data, '$.config') = ?
    AND json_extract(data, '$.status') = 'confirmed'`,
    )
    .get(owner, config);
  return Number(row?.slot ?? 0);
}

export function saveCommand(state: DemoState, command: Command): void {
  state.db
    .prepare(
      'INSERT INTO commands VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data',
    )
    .run(
      command.id,
      command.owner,
      command.agent,
      JSON.stringify(commandSchema.parse(command)),
    );
}

export function ownerCommands(state: DemoState, owner: string): Command[] {
  return state.db
    .prepare(
      `SELECT data FROM commands WHERE owner = ? ORDER BY CASE WHEN json_extract(data, '$.status') IN ('sign', 'submit', 'confirm') THEN 0 ELSE 1 END, rowid DESC LIMIT 100`,
    )
    .all(owner)
    .map((row) => commandSchema.parse(JSON.parse(z.string().parse(row.data))));
}

export function getCommand(
  state: DemoState,
  owner: string,
  id: string,
): Command | null {
  const row = state.db
    .prepare('SELECT data FROM commands WHERE owner = ? AND id = ?')
    .get(owner, id);
  return row
    ? commandSchema.parse(JSON.parse(z.string().parse(row.data)))
    : null;
}
