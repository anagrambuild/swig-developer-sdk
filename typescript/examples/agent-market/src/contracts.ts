import { z } from 'zod';

// Wallet pages run under a CSP that disallows dynamic code generation.
z.config({ jitless: true });

const amount = z.string().regex(/^\d+$/);
export const configSchema = z.object({
  configured: z.boolean(),
  network: z.literal('devnet'),
  policyId: z.string(),
  walletTemplateId: z.string(),
  policyName: z.string(),
  agentPublicKeys: z.array(z.string()).length(3),
  programId: z.string(),
});
export const loginSchema = z.object({ owner: z.string() });
export const walletSchema = z.object({
  wallet: z.string(),
  config: z.string(),
});
export const walletsSchema = z.object({ wallets: z.array(walletSchema) });
const activitySchema = z.object({
  id: z.string(),
  owner: z.string(),
  config: z.string().optional(),
  wallet: z.string().optional(),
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
  status: z.enum(['sign', 'submit', 'confirm', 'confirmed', 'rejected']),
  message: z.string(),
  limitRejected: z.boolean().optional(),
  signature: z.string().optional(),
  createdAt: z.number(),
  order: z
    .object({
      asset: z.number().int().min(0).max(9),
      buy: z.boolean(),
      quantity: amount,
    })
    .optional(),
});
export const commandSchema = activitySchema.extend({ transaction: z.string() });
export type Command = z.infer<typeof commandSchema>;
export const deskSchema = z.object({
  owner: z.string().nullable(),
  manager: z
    .object({ publicKey: z.string(), roleId: z.number().nullable() })
    .nullable(),
  applicationWallet: z.boolean(),
  slot: z.number(),
  program: z.string(),
  mint: z.string(),
  market: z.object({
    trades: amount,
    prices: z.array(amount).length(10),
    previous: z.array(amount).length(10),
    history: z.array(
      z.object({
        wallet: z.string(),
        sequence: amount,
        slot: amount,
        asset: z.number(),
        buy: z.boolean(),
        quantity: amount,
        price: amount,
        index: amount,
      }),
    ),
  }),
  wallet: walletSchema
    .extend({
      cash: amount,
      sol: amount,
      shares: z.array(amount).length(10).nullable(),
    })
    .nullable(),
  agents: z
    .array(
      z.object({
        id: z.number(),
        publicKey: z.string(),
        paused: z.boolean(),
        state: z.enum(['inactive', 'unfunded', 'ready', 'revoked']),
        roleId: z.number().nullable(),
        remaining: amount.nullable(),
        trades: z.number().int().nonnegative(),
      }),
    )
    .length(3),
  activity: z.array(activitySchema),
});
export type Desk = z.infer<typeof deskSchema>;
export const developerWalletsSchema = z.object({
  wallets: z.array(walletSchema.extend({ owner: z.string() })),
});
