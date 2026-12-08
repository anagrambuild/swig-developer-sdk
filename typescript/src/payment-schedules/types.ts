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
  /** Stable, opaque customer identity within the developer organization. */
  customerReference: string;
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
  'network' | 'cadence' | 'spendingWindowSlots'
> &
  PaymentTiming & {
    network?: Network;
    idempotencyKey: string;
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
  | { customerReference: string; status?: never }
  | { status: PaymentScheduleStatus; customerReference?: never };
export type ScheduledPaymentFilter =
  | { scheduleId: string; customerReference?: never; status?: never }
  | { customerReference: string; scheduleId?: never; status?: never }
  | {
      status: ScheduledPaymentStatus;
      scheduleId?: never;
      customerReference?: never;
    };
export interface ListPaymentSchedulesArgs {
  network?: Network;
  filters?: PaymentScheduleFilter[];
  pageSize?: number;
  pageToken?: string;
}
export interface ListScheduledPaymentsArgs {
  network?: Network;
  filters?: ScheduledPaymentFilter[];
  pageSize?: number;
  pageToken?: string;
}
export interface PaymentSchedulePage {
  schedules: PaymentSchedule[];
  nextPageToken?: string;
}
export interface ScheduledPaymentPage {
  payments: ScheduledPayment[];
  nextPageToken?: string;
}
export interface PaymentScheduleSummary {
  activeSchedules: bigint;
  peopleWithActiveSchedules: bigint;
  peopleWhoCanceled: bigint;
  pendingDuePayments: bigint;
  paidPayments: bigint;
  failedPayments: bigint;
  asOf: string;
}
