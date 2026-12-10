import type { Network } from '../types/common.js';
import type { AddRoleAction } from '../types/wallet-actions.js';

export type PaymentCadence = 'oneTime' | 'daily' | 'weekly' | 'monthly';
export type PaymentScheduleStatus =
  'pendingAuthorization' | 'active' | 'completed' | 'canceled' | 'paused';
export type ScheduledPaymentStatus =
  'due' | 'preparing' | 'inFlight' | 'paid' | 'failed' | 'canceled';
export type PaymentFailureReason =
  | 'insufficientFunds'
  | 'spendingLimit'
  | 'sponsorUnavailable'
  | 'transactionRejected'
  | 'transactionExpired'
  | 'unsupportedAsset';
export type PaymentCancellationReason =
  'requested' | 'permissionRevoked' | 'permissionChanged';
export type ScheduledPaymentAsset =
  { kind: 'nativeSol' } | { kind: 'token'; mint: string };
export type PaymentTiming =
  | { cadence: 'oneTime'; spendingWindowSlots?: never }
  | { cadence: 'daily' | 'weekly' | 'monthly'; spendingWindowSlots: bigint };
export type PaymentScheduleTerms = PaymentTiming & {
  network: Network;
  swigConfigAddress: string;
  asset: ScheduledPaymentAsset;
  recipientOwner: string;
  /** Exact lamports or token base units. */
  amountBaseUnits: bigint;
  /** RFC 3339 timestamp. The first payment is due at this time. */
  firstDueAt: string;
  /** Exclusive RFC 3339 timestamp. */
  endAt?: string;
};
export type CreatePaymentScheduleArgs = Omit<
  PaymentScheduleTerms,
  'network' | 'cadence' | 'spendingWindowSlots' | 'firstDueAt'
> &
  PaymentTiming & {
    network?: Network;
    idempotencyKey: string;
    /** RFC 3339 timestamp. Omit to start now; the server fixes the due time once.
     * Payment waits for schedule activation. */
    firstDueAt?: string;
  };
export interface PaymentSchedule {
  id: string;
  terms: PaymentScheduleTerms;
  walletAddress: string;
  destinationAddress: string;
  executorPublicKey: string;
  roleId?: number;
  status: PaymentScheduleStatus;
  nextDueAt?: string;
  activatedAt?: string;
  canceledAt?: string;
  cancellationReason?: PaymentCancellationReason;
  completedAt?: string;
  createdAt: string;
  pauseReason?: PaymentFailureReason;
  pausedAt?: string;
}
export interface ScheduledPayment {
  id: string;
  scheduleId: string;
  dueAt: string;
  status: ScheduledPaymentStatus;
  failureReason?: PaymentFailureReason;
  transactionSignature?: string;
  lastCheckedAt?: string;
  resolvedAt?: string;
  finalizedSlot?: bigint;
  submissionAuthorizedAt?: string;
  feePayerAddress?: string;
}
export interface CreatePaymentScheduleResult {
  schedule: PaymentSchedule;
  /** Pass these to the existing owner-approved AddRole operation. */
  requiredRoleActions: AddRoleAction[];
}
export interface ActivatePaymentScheduleArgs {
  scheduleId: string;
  roleId: number;
  grantTransactionSignature: string;
}
export interface GetPaymentScheduleResult {
  schedule: PaymentSchedule;
  upcomingDueDates: string[];
}
export interface CancelPaymentScheduleResult {
  schedule: PaymentSchedule;
  /** Cancellation stops new submissions; this payment still needs reconciliation. */
  inFlightPaymentId?: string;
}
export type PaymentScheduleFilter =
  | { status: PaymentScheduleStatus; swigConfigAddress?: never }
  | { swigConfigAddress: string; status?: never };
export type ScheduledPaymentFilter =
  | { scheduleId: string; status?: never; swigConfigAddress?: never }
  | {
      status: ScheduledPaymentStatus;
      scheduleId?: never;
      swigConfigAddress?: never;
    }
  | { swigConfigAddress: string; scheduleId?: never; status?: never };
export interface ListPaymentSchedulesArgs {
  network?: Network;
  filters?: PaymentScheduleFilter[];
  limit?: number;
}
export interface ListScheduledPaymentsArgs {
  network?: Network;
  filters?: ScheduledPaymentFilter[];
  limit?: number;
}
export interface ListPaymentSchedulesResult {
  schedules: PaymentSchedule[];
}
export interface ListScheduledPaymentsResult {
  payments: ScheduledPayment[];
}
export interface PaymentScheduleSummary {
  activeSchedules: bigint;
  pendingDuePayments: bigint;
  paidPayments: bigint;
  failedPayments: bigint;
  asOf: string;
}
