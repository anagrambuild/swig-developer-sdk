import { z } from 'zod';
import type { DemoState } from './state';

export const commandSchema = z.object({
  id: z.string().uuid(),
  owner: z.string(),
  agent: z.number().int().min(0).max(2),
  kind: z.enum(['join', 'trade', 'probe', 'revoke']),
  status: z.enum(['sign', 'submit', 'confirm', 'confirmed', 'rejected']),
  transaction: z.string(),
  signature: z.string().optional(),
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
