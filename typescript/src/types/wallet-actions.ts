import type { Amount, Network } from './common.js';
import type { SolanaInstructionInput } from './instruction.js';
import type { CreateWalletResult } from './transaction.js';

export type WalletAuthority =
  | { ed25519: { publicKey: string } }
  | { secp256k1: { publicKey: string } }
  | { secp256r1: { publicKey: string } }
  | { programExecProof: { roleId: number; zkProof: string } }
  | {
      participantSet: {
        address: string;
        roleId?: number;
      };
    };

export type DirectWalletAuthority = Extract<
  WalletAuthority,
  { ed25519: unknown } | { secp256k1: unknown } | { secp256r1: unknown }
>;

export type NonParticipantWalletAuthority = Exclude<
  WalletAuthority,
  { participantSet: unknown }
>;

export type AddRoleRequesterAuthority = Extract<
  WalletAuthority,
  { ed25519: unknown } | { secp256r1: unknown }
>;

export type AuthorizationLockRequesterAuthority = Exclude<
  WalletAuthority,
  { programExecProof: unknown }
>;

export type RoleAuthority =
  DirectWalletAuthority | { participantSet: { address: string } };

export type WalletAuthorityKind = 'ed25519' | 'secp256k1' | 'secp256r1';

export type AddRoleAction =
  | { type: 'all' }
  | { type: 'allButManageAuthority' }
  | { type: 'manageAuthority' }
  | { type: 'solLimit'; amount: Amount }
  | { type: 'solRecurringLimit'; recurringAmount: Amount; window: Amount }
  | { type: 'solDestinationLimit'; amount: Amount; destination: string }
  | {
      type: 'solRecurringDestinationLimit';
      recurringAmount: Amount;
      window: Amount;
      destination: string;
    }
  | { type: 'tokenLimit'; mint: string; amount: Amount }
  | {
      type: 'tokenRecurringLimit';
      mint: string;
      recurringAmount: Amount;
      window: Amount;
    }
  | {
      type: 'tokenDestinationLimit';
      mint: string;
      amount: Amount;
      destination: string;
    }
  | {
      type: 'tokenRecurringDestinationLimit';
      mint: string;
      recurringAmount: Amount;
      window: Amount;
      destination: string;
    }
  | { type: 'program'; programId: string }
  | { type: 'programAll' }
  | { type: 'programCurated' }
  | { type: 'stakeLimit'; amount: Amount }
  | { type: 'stakeRecurringLimit'; recurringAmount: Amount; window: Amount }
  | { type: 'stakeAll' }
  | { type: 'subAccount' }
  /** Oracle amounts are micro-USD: 1 USD is 1,000,000. `window` is in slots. */
  | { type: 'oracleLimit'; amount: Amount }
  | { type: 'oracleRecurringLimit'; recurringAmount: Amount; window: Amount };

export interface AddRoleArgs {
  feePayer: string;
  authority: RoleAuthority;
  actions: AddRoleAction[];
  requesterAuthority?: AddRoleRequesterAuthority;
  network?: Network;
}

export interface CreateWalletArgs {
  roleAuthorities?: import('./policy.js').RoleAuthorityBinding[];
  policyId?: string;
  feePayer: string;
  initialUser?: DirectWalletAuthority;
  recovery?: {
    guardianPubkey?: string;
    delaySeconds?: number;
    targetRoleId?: number;
  };
  network?: Network;
}

export type CreateWalletResponse = CreateWalletResult;

/**
 * How a spend by a role with an oracle USD limit gets its price quote: attached at once
 * (`auto`), or left for `swig.oracle.refreshQuote` after slow signing such as a passkey.
 */
export type OracleQuoteMode = 'auto' | 'defer';

export interface BaseTransferArgs {
  feePayer: string;
  requesterAuthority?: WalletAuthority;
  amount: Amount;
  network?: Network;
  oracleQuote?: OracleQuoteMode;
}

export interface TransferSolArgs extends BaseTransferArgs {
  destination: string;
  mint?: undefined;
}

export interface TransferTokenArgs extends BaseTransferArgs {
  mint: string;
  destinationOwner: string;
}

export type TransferArgs = TransferSolArgs | TransferTokenArgs;

export type PrepareOperation =
  | {
      type: 'transferSol';
      destination: string;
      amount: Amount;
    }
  | {
      type: 'transferToken';
      mint: string;
      destinationOwner: string;
      amount: Amount;
    };

export interface PrepareArgs {
  feePayer: string;
  requesterAuthority?: WalletAuthority;
  operations: PrepareOperation[];
  network?: Network;
  oracleQuote?: OracleQuoteMode;
}

export interface SwapArgs {
  feePayer: string;
  requesterAuthority?: NonParticipantWalletAuthority;
  inputMint: string;
  outputMint: string;
  amount: Amount;
  slippageBps?: number;
  destinationAccount?: string;
  wrapAndUnwrapSol?: boolean;
  tipAmountLamports?: Amount;
  computeUnitPricePercentile?: string;
  maxAccounts?: number;
  mode?: string;
  blockhashSlotsToExpiry?: number;
  network?: Network;
}

export interface BaseRecoveryArgs {
  feePayer: string;
  network?: Network;
}

export interface AddRecoveryAuthorityArgs extends BaseRecoveryArgs {
  requesterAuthority?: NonParticipantWalletAuthority;
}

export interface ConfigureRecoveryArgs extends BaseRecoveryArgs {
  guardianPubkey: string;
  delaySeconds?: number;
  targetRoleId?: number;
}

export interface PrepareRecoverySetupArgs
  extends AddRecoveryAuthorityArgs, ConfigureRecoveryArgs {}

export type StartRecoveryArgs = BaseRecoveryArgs & {
  newAuthority: string;
  newAuthorityKind: WalletAuthorityKind;
} & (
    | {
        guardianPubkey: string;
        guardianSwigAddress?: never;
        guardianRequesterAuthority?: never;
      }
    | {
        guardianPubkey?: never;
        guardianSwigAddress: string;
        guardianRequesterAuthority: NonParticipantWalletAuthority;
      }
  );

export interface CancelRecoveryArgs extends BaseRecoveryArgs {
  requesterAuthority?: NonParticipantWalletAuthority;
}

export type ExecuteRecoveryArgs = BaseRecoveryArgs & {
  newAuthority: string;
  newAuthorityKind: WalletAuthorityKind;
} & (
    | {
        guardianSwigAddress?: never;
        guardianRequesterAuthority?: never;
      }
    | {
        guardianSwigAddress: string;
        guardianRequesterAuthority: NonParticipantWalletAuthority;
      }
  );

export interface BuildTransactionArgs {
  feePayer: string;
  requesterAuthority?: WalletAuthority;
  instructions: SolanaInstructionInput[];
  addressLookupTableAccounts?: string[];
  network?: Network;
  oracleQuote?: OracleQuoteMode;
}

export interface SetRentClaimerArgs {
  feePayer: string;
  rentClaimer: string;
  requesterAuthority?: Extract<WalletAuthority, { ed25519: unknown }>;
  network?: Network;
}

/**
 * Exactly one expiry form, matching the backend oneof: an absolute slot or a
 * duration in slots from the current slot.
 */
export type AuthorizationLockExpiry =
  | { expirySlot: Amount; durationSlots?: never }
  | { durationSlots: Amount; expirySlot?: never };

export type AddAuthorizationLockArgs = {
  feePayer: string;
  /** SPL mint to reserve. Omit for native SOL. */
  mint?: string;
  /**
   * Lamports for native SOL, or token base units for an SPL mint. Other roles
   * can't spend it while the lock is active; the holder's spends capture it.
   */
  amount: Amount;
  /**
   * Ed25519 (a direct role key or any session role's session key), Secp256k1,
   * Secp256r1, or a ParticipantSet bound to a ProgramExec role. Secp responses
   * carry a signature request; ParticipantSet responses carry an approval plan.
   */
  requesterAuthority?: AuthorizationLockRequesterAuthority;
  network?: Network;
} & AuthorizationLockExpiry;

export interface RemoveAuthorizationLockArgs {
  feePayer: string;
  lockId: number;
  /**
   * Ed25519 (a direct role key or any session role's session key), Secp256k1,
   * Secp256r1, or a ParticipantSet bound to a ProgramExec role. Secp responses
   * carry a signature request; ParticipantSet responses carry an approval plan.
   */
  requesterAuthority?: AuthorizationLockRequesterAuthority;
  network?: Network;
}
