import { z } from 'zod';

// Wallet pages run under a CSP that disallows dynamic code generation.
z.config({ jitless: true });

const amount = z.string().regex(/^\d+$/);
export const configSchema = z.object({
  configured: z.boolean(),
  network: z.literal('devnet'),
  policyId: z.string(),
  agentPublicKeys: z.array(z.string()).length(3),
  programId: z.string(),
});
export const challengeSchema = z.object({ message: z.string() });
export const loginSchema = z.object({ owner: z.string() });
export const flowSchema = z.object({
  state: z.enum([
    'reserved',
    'creating',
    'awaiting-approval',
    'adding-agent',
    'verifying',
    'ready',
    'failed',
  ]),
  walletAddress: z.string(),
  configAddress: z.string(),
  owner: z.string(),
  agentPublicKey: z.string(),
  failedSignature: z.string().optional(),
  transaction: z.string().optional(),
});
export type WalletFlow = z.infer<typeof flowSchema>;
const activitySchema = z.object({
  id: z.string(),
  agent: z.number().int().min(0).max(2),
  kind: z.enum(['join', 'trade', 'probe', 'revoke']),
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
  vaults: z
    .array(
      z.object({
        id: z.number(),
        publicKey: z.string(),
        paused: z.boolean(),
        state: z.enum(['inactive', 'unfunded', 'ready', 'revoked']),
        wallet: z.string().nullable(),
        config: z.string().nullable(),
        cash: amount.nullable(),
        sol: amount.nullable(),
        shares: z.array(amount).length(10).nullable(),
        remaining: amount.nullable(),
      }),
    )
    .length(3),
  activity: z.array(activitySchema),
});
export type Desk = z.infer<typeof deskSchema>;
