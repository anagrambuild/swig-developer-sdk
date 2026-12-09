import { PublicKey, SystemProgram } from '@solana/web3.js';
import bs58 from 'bs58';
import type { Network } from '../types/common.js';
import type { AddRoleAction } from '../types/wallet-actions.js';
import type {
  PaymentCadence,
  PaymentCancellationReason,
  PaymentFailureReason,
  PaymentSchedule,
  PaymentScheduleStatus,
  PaymentScheduleTerms,
  PaymentTiming,
  ScheduledPayment,
  ScheduledPaymentStatus,
} from './types.js';

export function validateObject(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new Error('Invalid payment schedule object');
  return value;
}
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function validateText(value: unknown): string {
  if (typeof value !== 'string' || !value)
    throw new Error('Expected a nonempty string');
  return value;
}
export function validateUuid(value: unknown): string {
  const result = validateText(value);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      result,
    )
  ) {
    throw new Error('Invalid schedule or payment ID');
  }
  return result;
}
export function validateAddress(value: unknown): string {
  const result = validateText(value);
  if (new PublicKey(result).toBase58() !== result)
    throw new Error('Invalid address');
  return result;
}
export function validateSignature(value: unknown): string {
  const result = validateText(value);
  if (bs58.decode(result).length !== 64)
    throw new Error('Invalid transaction signature');
  return result;
}
export function validateTimestamp(value: unknown): string {
  const result = validateText(value);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(
      result,
    ) ||
    !Number.isFinite(Date.parse(result))
  ) {
    throw new Error('Expected an RFC 3339 timestamp');
  }
  return result;
}
function optionalTime(value: unknown): string | undefined {
  return value == null ? undefined : validateTimestamp(value);
}
export function validateInteger(value: unknown, max: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > max
  ) {
    throw new Error('Invalid integer');
  }
  return value;
}
export function parseU64(value: unknown): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value))
    throw new Error('Expected a decimal uint64 string');
  const result = BigInt(value);
  if (result > 18446744073709551615n) throw new Error('uint64 overflow');
  return result;
}
export function amount(value: bigint): string {
  if (typeof value !== 'bigint' || value <= 0n)
    throw new Error('Expected a positive bigint amount');
  return parseU64(value.toString()).toString();
}
export function validateNetwork(value: Network | undefined): Network {
  if (value !== 'mainnet' && value !== 'devnet')
    throw new Error('network must be mainnet or devnet');
  return value;
}
export function wireNetwork(value: Network): string {
  return validateNetwork(value) === 'mainnet'
    ? 'NETWORK_MAINNET'
    : 'NETWORK_DEVNET';
}
export function wireCadence(value: PaymentCadence): string {
  switch (value) {
    case 'oneTime':
      return 'CADENCE_ONE_TIME';
    case 'daily':
      return 'CADENCE_DAILY';
    case 'weekly':
      return 'CADENCE_WEEKLY';
    case 'monthly':
      return 'CADENCE_MONTHLY';
    default:
      throw new Error('Invalid cadence');
  }
}
export function wireScheduleStatus(value: PaymentScheduleStatus): string {
  switch (value) {
    case 'pendingAuthorization':
      return 'SCHEDULE_STATUS_PENDING_AUTHORIZATION';
    case 'active':
      return 'SCHEDULE_STATUS_ACTIVE';
    case 'completed':
      return 'SCHEDULE_STATUS_COMPLETED';
    case 'canceled':
      return 'SCHEDULE_STATUS_CANCELED';
    case 'paused':
      return 'SCHEDULE_STATUS_PAUSED';
    default:
      throw new Error('Invalid schedule status');
  }
}
export function wirePaymentStatus(value: ScheduledPaymentStatus): string {
  switch (value) {
    case 'due':
      return 'PAYMENT_STATUS_DUE';
    case 'preparing':
      return 'PAYMENT_STATUS_PREPARING';
    case 'inFlight':
      return 'PAYMENT_STATUS_IN_FLIGHT';
    case 'paid':
      return 'PAYMENT_STATUS_PAID';
    case 'failed':
      return 'PAYMENT_STATUS_FAILED';
    case 'canceled':
      return 'PAYMENT_STATUS_CANCELED';
    default:
      throw new Error('Invalid payment status');
  }
}
function scheduleStatus(value: unknown): PaymentScheduleStatus {
  switch (value) {
    case 'SCHEDULE_STATUS_PENDING_AUTHORIZATION':
      return 'pendingAuthorization';
    case 'SCHEDULE_STATUS_ACTIVE':
      return 'active';
    case 'SCHEDULE_STATUS_COMPLETED':
      return 'completed';
    case 'SCHEDULE_STATUS_CANCELED':
      return 'canceled';
    case 'SCHEDULE_STATUS_PAUSED':
      return 'paused';
    default:
      throw new Error('Invalid schedule status');
  }
}
function paymentStatus(value: unknown): ScheduledPaymentStatus {
  switch (value) {
    case 'PAYMENT_STATUS_DUE':
      return 'due';
    case 'PAYMENT_STATUS_PREPARING':
      return 'preparing';
    case 'PAYMENT_STATUS_IN_FLIGHT':
      return 'inFlight';
    case 'PAYMENT_STATUS_PAID':
      return 'paid';
    case 'PAYMENT_STATUS_FAILED':
      return 'failed';
    case 'PAYMENT_STATUS_CANCELED':
      return 'canceled';
    default:
      throw new Error('Invalid payment status');
  }
}
function failure(value: unknown): PaymentFailureReason | undefined {
  switch (value) {
    case undefined:
    case null:
      return undefined;
    case 'FAILURE_REASON_INSUFFICIENT_FUNDS':
      return 'insufficientFunds';
    case 'FAILURE_REASON_SPENDING_LIMIT':
      return 'spendingLimit';
    case 'FAILURE_REASON_SPONSOR_UNAVAILABLE':
      return 'sponsorUnavailable';
    case 'FAILURE_REASON_TRANSACTION_REJECTED':
      return 'transactionRejected';
    case 'FAILURE_REASON_TRANSACTION_EXPIRED':
      return 'transactionExpired';
    case 'FAILURE_REASON_UNSUPPORTED_ASSET':
      return 'unsupportedAsset';
    default:
      throw new Error('Invalid failure reason');
  }
}
function cancellation(value: unknown): PaymentCancellationReason | undefined {
  switch (value) {
    case undefined:
    case null:
      return undefined;
    case 'CANCELLATION_REASON_REQUESTED':
      return 'requested';
    case 'CANCELLATION_REASON_PERMISSION_REVOKED':
      return 'permissionRevoked';
    case 'CANCELLATION_REASON_PERMISSION_CHANGED':
      return 'permissionChanged';
    default:
      throw new Error('Invalid cancellation reason');
  }
}
function terms(value: unknown): PaymentScheduleTerms {
  const item = validateObject(value);
  const net =
    item.network === 'NETWORK_MAINNET'
      ? 'mainnet'
      : item.network === 'NETWORK_DEVNET'
        ? 'devnet'
        : undefined;
  let timing: PaymentTiming;
  if (item.cadence === 'CADENCE_ONE_TIME') {
    if (item.spendingWindowSlots != null)
      throw new Error('One-time schedule has a spending window');
    timing = { cadence: 'oneTime' };
  } else {
    const cadence =
      item.cadence === 'CADENCE_DAILY'
        ? 'daily'
        : item.cadence === 'CADENCE_WEEKLY'
          ? 'weekly'
          : item.cadence === 'CADENCE_MONTHLY'
            ? 'monthly'
            : undefined;
    if (!cadence) throw new Error('Invalid cadence');
    const window = parseU64(item.spendingWindowSlots);
    if (window === 0n) throw new Error('Spending window must be positive');
    timing = { cadence, spendingWindowSlots: window };
  }
  if ((item.nativeSol != null) === (item.token != null))
    throw new Error('Expected one asset');
  if (item.nativeSol != null) validateObject(item.nativeSol);
  const result: PaymentScheduleTerms = {
    ...timing,
    network: validateNetwork(net),
    swigConfigAddress: validateAddress(item.swigConfigAddress),
    asset:
      item.token != null
        ? {
            kind: 'token',
            mint: validateAddress(validateObject(item.token).mint),
          }
        : { kind: 'nativeSol' },
    recipientOwner: validateAddress(item.recipientOwner),
    amountBaseUnits: parseU64(item.amountBaseUnits),
    firstDueAt: validateTimestamp(item.firstDueAt),
    endAt: optionalTime(item.endAt),
  };
  if (
    result.amountBaseUnits === 0n ||
    (result.endAt && Date.parse(result.endAt) <= Date.parse(result.firstDueAt))
  )
    throw new Error('Invalid schedule terms');
  return result;
}
export function schedule(value: unknown, expectedId?: string): PaymentSchedule {
  const item = validateObject(value);
  const id = validateUuid(item.id);
  if (expectedId && id !== expectedId)
    throw new Error('Schedule response ID mismatch');
  return {
    id,
    terms: terms(item.terms),
    walletAddress: validateAddress(item.walletAddress),
    destinationAddress: validateAddress(item.destinationAddress),
    executorPublicKey: validateAddress(item.executorPublicKey),
    roleId:
      item.roleId == null
        ? undefined
        : validateInteger(item.roleId, 4294967295),
    status: scheduleStatus(item.status),
    nextDueAt: optionalTime(item.nextDueAt),
    activatedAt: optionalTime(item.activatedAt),
    canceledAt: optionalTime(item.canceledAt),
    cancellationReason: cancellation(item.cancellationReason),
    completedAt: optionalTime(item.completedAt),
    createdAt: validateTimestamp(item.createdAt),
    pauseReason: failure(item.pauseReason),
    pausedAt: optionalTime(item.pausedAt),
  };
}
export function payment(value: unknown): ScheduledPayment {
  const item = validateObject(value);
  return {
    id: validateUuid(item.id),
    scheduleId: validateUuid(item.scheduleId),
    dueAt: validateTimestamp(item.dueAt),
    status: paymentStatus(item.status),
    failureReason: failure(item.failureReason),
    transactionSignature:
      item.transactionSignature == null
        ? undefined
        : validateSignature(item.transactionSignature),
    lastCheckedAt: optionalTime(item.lastCheckedAt),
    resolvedAt: optionalTime(item.resolvedAt),
    finalizedSlot:
      item.finalizedSlot == null ? undefined : parseU64(item.finalizedSlot),
    submissionAuthorizedAt: optionalTime(item.submissionAuthorizedAt),
    feePayerAddress:
      item.feePayerAddress == null
        ? undefined
        : validateAddress(item.feePayerAddress),
  };
}
export function validateArray(value: unknown): unknown[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('Expected an array');
  return value;
}
export function validateRequiredActions(
  value: unknown,
  result: PaymentSchedule,
): AddRoleAction[] {
  const actions = validateArray(value);
  if (actions.length !== 2)
    throw new Error(
      'Expected a destination limit and transfer program permission',
    );
  const programAction = validateObject(actions[1]);
  if (Object.keys(programAction).length !== 1)
    throw new Error('Unexpected role permissions');
  const programId = validateAddress(
    validateObject(programAction.program).programId,
  );
  const expectedActions = paymentScheduleRoleActions(result);
  const expectedProgram = expectedActions[1];
  if (
    expectedProgram?.type !== 'program' ||
    programId !== expectedProgram.programId
  )
    throw new Error(
      result.terms.asset.kind === 'token'
        ? 'Transfer program does not match the token destination'
        : 'Unexpected transfer program',
    );
  const action = validateObject(actions[0]);
  const { asset, amountBaseUnits, spendingWindowSlots } = result.terms;
  const name =
    asset.kind === 'token'
      ? spendingWindowSlots === undefined
        ? 'tokenDestinationLimit'
        : 'tokenRecurringDestinationLimit'
      : spendingWindowSlots === undefined
        ? 'solDestinationLimit'
        : 'solRecurringDestinationLimit';
  if (Object.keys(action).length !== 1)
    throw new Error('Unexpected role permissions');
  const permission = validateObject(action[name]);
  if (
    validateAddress(permission.destination) !== result.destinationAddress ||
    parseU64(
      permission[
        spendingWindowSlots === undefined ? 'amount' : 'recurringAmount'
      ],
    ) !== amountBaseUnits ||
    (spendingWindowSlots !== undefined &&
      parseU64(permission.window) !== spendingWindowSlots) ||
    (asset.kind === 'token' && validateAddress(permission.mint) !== asset.mint)
  ) {
    throw new Error('Role permission does not match the schedule');
  }
  return expectedActions;
}

/** Rebuild the exact destination limit and transfer permission for a saved schedule. */
export function paymentScheduleRoleActions(
  schedule: PaymentSchedule,
): AddRoleAction[] {
  const {
    asset,
    amountBaseUnits,
    cadence,
    spendingWindowSlots,
    recipientOwner,
  } = schedule.terms;
  const destination = validateAddress(schedule.destinationAddress);
  const recipient = validateAddress(recipientOwner);
  amount(amountBaseUnits);
  wireCadence(cadence);
  if (cadence === 'oneTime') {
    if (spendingWindowSlots !== undefined)
      throw new Error('One-time payments do not have a spending window');
  } else {
    amount(spendingWindowSlots);
  }
  let programId: string;
  let limit: AddRoleAction;
  if (asset.kind === 'token') {
    const mint = validateAddress(asset.mint);
    const matchingProgram = [
      'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
    ].find((candidate) => {
      const [tokenAccount] = PublicKey.findProgramAddressSync(
        [
          new PublicKey(recipient).toBytes(),
          new PublicKey(candidate).toBytes(),
          new PublicKey(mint).toBytes(),
        ],
        new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'),
      );
      return tokenAccount.toBase58() === destination;
    });
    if (matchingProgram === undefined)
      throw new Error('Transfer program does not match the token destination');
    programId = matchingProgram;
    limit =
      spendingWindowSlots === undefined
        ? {
            type: 'tokenDestinationLimit',
            mint,
            amount: amountBaseUnits,
            destination,
          }
        : {
            type: 'tokenRecurringDestinationLimit',
            mint,
            recurringAmount: amountBaseUnits,
            window: spendingWindowSlots,
            destination,
          };
  } else {
    if (asset.kind !== 'nativeSol')
      throw new Error('Unsupported schedule asset');
    if (destination !== recipient)
      throw new Error('SOL destination does not match the recipient');
    programId = SystemProgram.programId.toBase58();
    limit =
      spendingWindowSlots === undefined
        ? { type: 'solDestinationLimit', amount: amountBaseUnits, destination }
        : {
            type: 'solRecurringDestinationLimit',
            recurringAmount: amountBaseUnits,
            window: spendingWindowSlots,
            destination,
          };
  }
  return [limit, { type: 'program', programId }];
}
