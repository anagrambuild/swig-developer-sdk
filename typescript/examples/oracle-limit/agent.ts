/**
 * An agent with a daily USD budget. The wallet's root authority grants an agent key $50 a day
 * for SOL and every token, and the agent spends from it with the same calls as any other role:
 * the SDK attaches the signed price quote the budget is charged against.
 *
 * Devnet only for now. The organization needs a Pro, Ultra or Enterprise plan, with its
 * paymaster registered as the developer signer in the dashboard.
 */
import { Keypair, VersionedTransaction } from '@solana/web3.js';
import type {
  PreparedTransaction,
  SubmittedTransaction,
  SwigClient,
} from '@swig-wallet/developer-sdk';
import {
  microUsdToUsd,
  remainingOracleBudget,
  usdToMicroUsd,
} from '@swig-wallet/developer-sdk';
import { signPreparedTransaction } from '@swig-wallet/developer-sdk/signers';

/** About a day of slots. */
const DAY_IN_SLOTS = 216_000n;

/** Prepares the role; the wallet's root authority signs it like any other change of roles. */
export function grantDailyBudget(
  swig: SwigClient,
  args: {
    swigConfigAddress: string;
    feePayer: string;
    agentPublicKey: string;
    usdPerDay: string;
  },
): Promise<PreparedTransaction> {
  return swig.wallets.use(args.swigConfigAddress).roles.add({
    feePayer: args.feePayer,
    authority: { ed25519: { publicKey: args.agentPublicKey } },
    actions: [
      { type: 'programAll' },
      {
        type: 'oracleRecurringLimit',
        recurringAmount: usdToMicroUsd(args.usdPerDay),
        window: DAY_IN_SLOTS,
      },
    ],
  });
}

/**
 * The agent pays from its budget. The transfer comes back with a fresh quote attached; the
 * agent signs it and the paymaster, which is also the developer signer, sponsors it. Both
 * have to happen within the quote's 16 slots.
 */
export async function agentPays(
  swig: SwigClient,
  args: {
    swigConfigAddress: string;
    paymaster: string;
    agent: Keypair;
    destination: string;
    lamports: bigint;
  },
): Promise<SubmittedTransaction> {
  const wallet = swig.wallets.use(args.swigConfigAddress, {
    requesterAuthority: {
      ed25519: { publicKey: args.agent.publicKey.toBase58() },
    },
  });
  const prepared = await wallet.transfer.sol({
    feePayer: args.paymaster,
    destination: args.destination,
    amount: args.lamports,
  });
  const signed = await signPreparedTransaction(prepared, {
    signTransaction: async (transaction) => {
      const versioned = VersionedTransaction.deserialize(
        Buffer.from(transaction, 'base64'),
      );
      versioned.sign([args.agent]);
      return Buffer.from(versioned.serialize()).toString('base64');
    },
  });
  return swig.transactions.sponsor({
    transaction: signed.transaction,
    network: 'devnet',
  });
}

/** What each budgeted role can still spend at `slot`, in dollars. */
export async function remainingBudgets(
  swig: SwigClient,
  swigConfigAddress: string,
  slot: bigint,
): Promise<Array<{ roleId: number; usd: string }>> {
  const { roles } = await swig.wallets.use(swigConfigAddress).listRoles();
  return roles.flatMap((role) => {
    const budget = remainingOracleBudget(role, slot);
    return budget.status === 'limited'
      ? [{ roleId: role.roleId, usd: microUsdToUsd(budget.remainingMicroUsd) }]
      : [];
  });
}
