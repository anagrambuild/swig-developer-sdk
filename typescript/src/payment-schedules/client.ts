import type { HttpClient } from '../core/index.js';
import type { Network } from '../types/common.js';
import * as codec from './codec.js';
import type {
  ActivatePaymentScheduleArgs,
  CancelPaymentScheduleResult,
  CreatePaymentScheduleArgs,
  CreatePaymentScheduleResult,
  GetPaymentScheduleResult,
  ListPaymentSchedulesArgs,
  ListPaymentSchedulesResult,
  ListScheduledPaymentsArgs,
  ListScheduledPaymentsResult,
  PaymentSchedule,
  PaymentScheduleFilter,
  PaymentScheduleSummary,
  ScheduledPaymentFilter,
} from './types.js';

const path = '/transaction/api/payment-schedules';

/** Developer-authenticated schedules. Owner approval uses the existing AddRole flow. */
export class PaymentSchedulesClient {
  constructor(
    private readonly http: HttpClient,
    private readonly defaultNetwork?: Network,
  ) {}

  create = async (
    args: CreatePaymentScheduleArgs,
  ): Promise<CreatePaymentScheduleResult> => {
    const network = codec.validateNetwork(args.network ?? this.defaultNetwork);
    const cadence = codec.wireCadence(args.cadence);
    if (args.cadence === 'oneTime' && args.spendingWindowSlots !== undefined)
      throw new Error('One-time payments do not have a spending window');
    const spendingWindowSlots =
      args.cadence === 'oneTime'
        ? undefined
        : codec.amount(args.spendingWindowSlots);
    const firstDueAt =
      args.firstDueAt === undefined
        ? undefined
        : codec.validateTimestamp(args.firstDueAt);
    const endAt =
      args.endAt === undefined
        ? undefined
        : codec.validateTimestamp(args.endAt);
    if (
      firstDueAt !== undefined &&
      endAt &&
      Date.parse(endAt) <= Date.parse(firstDueAt)
    )
      throw new Error('endAt must follow firstDueAt');
    let asset: { nativeSol: object } | { token: { mint: string } };
    switch (args.asset.kind) {
      case 'nativeSol':
        asset = { nativeSol: {} };
        break;
      case 'token':
        asset = { token: { mint: codec.validateAddress(args.asset.mint) } };
        break;
      default:
        throw new Error('Unsupported schedule asset');
    }
    const terms = {
      network: codec.wireNetwork(network),
      swigConfigAddress: codec.validateAddress(args.swigConfigAddress),
      ...asset,
      recipientOwner: codec.validateAddress(args.recipientOwner),
      amountBaseUnits: codec.amount(args.amountBaseUnits),
      cadence,
      firstDueAt,
      endAt,
      spendingWindowSlots,
    };
    const result = codec.validateObject(
      await this.http.post<unknown>(path, {
        idempotencyKey: codec.validateText(args.idempotencyKey),
        terms,
      }),
    );
    const schedule = codec.schedule(result.schedule);
    const returned = schedule.terms;
    if (
      returned.network !== network ||
      returned.swigConfigAddress !== args.swigConfigAddress ||
      returned.recipientOwner !== args.recipientOwner ||
      returned.amountBaseUnits !== args.amountBaseUnits ||
      returned.cadence !== args.cadence ||
      returned.spendingWindowSlots !== args.spendingWindowSlots ||
      (firstDueAt !== undefined &&
        Date.parse(returned.firstDueAt) !== Date.parse(firstDueAt)) ||
      (returned.endAt === undefined) !== (endAt === undefined) ||
      (returned.endAt &&
        endAt &&
        Date.parse(returned.endAt) !== Date.parse(endAt)) ||
      returned.asset.kind !== args.asset.kind ||
      (returned.asset.kind === 'token' &&
        args.asset.kind === 'token' &&
        returned.asset.mint !== args.asset.mint)
    ) {
      throw new Error('Created schedule does not match requested terms');
    }
    return {
      schedule,
      requiredRoleActions: codec.validateRequiredActions(
        result.requiredRoleActions,
        schedule,
      ),
    };
  };

  activate = async (
    args: ActivatePaymentScheduleArgs,
  ): Promise<PaymentSchedule> => {
    const scheduleId = codec.validateUuid(args.scheduleId);
    const roleId = codec.validateInteger(args.roleId, 4294967295);
    const result = codec.validateObject(
      await this.http.post<unknown>(`${path}/${scheduleId}/activate`, {
        scheduleId,
        roleId,
        grantTransactionSignature: codec.validateSignature(
          args.grantTransactionSignature,
        ),
      }),
    );
    const schedule = codec.schedule(result.schedule, scheduleId);
    if (schedule.roleId !== roleId)
      throw new Error('Activated role ID mismatch');
    return schedule;
  };

  get = async (args: {
    scheduleId: string;
    upcomingLimit?: number;
  }): Promise<GetPaymentScheduleResult> => {
    const scheduleId = codec.validateUuid(args.scheduleId);
    const query = new URLSearchParams();
    if (args.upcomingLimit !== undefined)
      query.set(
        'upcomingLimit',
        codec.validateInteger(args.upcomingLimit, 100).toString(),
      );
    const result = codec.validateObject(
      await this.http.get<unknown>(
        `${path}/${scheduleId}${query.size ? `?${query}` : ''}`,
      ),
    );
    const schedule = codec.schedule(result.schedule, scheduleId);
    const upcomingDueDates = codec
      .validateArray(result.upcomingDueDates)
      .map(codec.validateTimestamp);
    if (upcomingDueDates.length > (args.upcomingLimit || 10))
      throw new Error('Too many upcoming dates');
    return { schedule, upcomingDueDates };
  };

  cancel = async (args: {
    scheduleId: string;
  }): Promise<CancelPaymentScheduleResult> => {
    const scheduleId = codec.validateUuid(args.scheduleId);
    const result = codec.validateObject(
      await this.http.post<unknown>(`${path}/${scheduleId}/cancel`, {
        scheduleId,
      }),
    );
    return {
      schedule: codec.schedule(result.schedule, scheduleId),
      inFlightPaymentId:
        result.inFlightPaymentId == null
          ? undefined
          : codec.validateUuid(result.inFlightPaymentId),
    };
  };

  /** Explicitly resumes a paused recurring schedule at its next future date. */
  resume = async (args: { scheduleId: string }): Promise<PaymentSchedule> => {
    const scheduleId = codec.validateUuid(args.scheduleId);
    const result = codec.validateObject(
      await this.http.post<unknown>(`${path}/${scheduleId}/resume`, {
        scheduleId,
      }),
    );
    return codec.schedule(result.schedule, scheduleId);
  };

  list = async (
    args: ListPaymentSchedulesArgs = {},
  ): Promise<ListPaymentSchedulesResult> => {
    const network = codec.validateNetwork(args.network ?? this.defaultNetwork);
    const filters = parseScheduleFilters(args.filters ?? []);
    const result = codec.validateObject(
      await this.http.post<unknown>(
        `${path}/list`,
        {
          network: codec.wireNetwork(network),
          filters,
          limit:
            args.limit === undefined
              ? undefined
              : codec.validateInteger(args.limit, 100),
        },
        { retry: true },
      ),
    );
    const schedules = codec
      .validateArray(result.schedules)
      .map((value) => codec.schedule(value));
    if (
      schedules.length > (args.limit || 25) ||
      schedules.some(
        (item) =>
          item.terms.network !== network ||
          (args.filters ?? []).some((filter) =>
            filter.status !== undefined
              ? item.status !== filter.status
              : item.terms.swigConfigAddress !== filter.swigConfigAddress,
          ),
      )
    ) {
      throw new Error('Schedule list does not match requested filters');
    }
    return { schedules };
  };

  payments = async (
    args: ListScheduledPaymentsArgs = {},
  ): Promise<ListScheduledPaymentsResult> => {
    const filters = parsePaymentFilters(args.filters ?? []);
    const result = codec.validateObject(
      await this.http.post<unknown>(
        '/transaction/api/scheduled-payments/list',
        {
          network: codec.wireNetwork(
            codec.validateNetwork(args.network ?? this.defaultNetwork),
          ),
          filters,
          limit:
            args.limit === undefined
              ? undefined
              : codec.validateInteger(args.limit, 100),
        },
        { retry: true },
      ),
    );
    const payments = codec.validateArray(result.payments).map(codec.payment);
    if (
      payments.length > (args.limit || 25) ||
      payments.some((item) =>
        (args.filters ?? []).some((filter) =>
          filter.status !== undefined
            ? item.status !== filter.status
            : filter.scheduleId !== undefined &&
              item.scheduleId !== filter.scheduleId,
        ),
      )
    ) {
      throw new Error('Payment list does not match requested filters');
    }
    return { payments };
  };

  summary = async (
    args: { network?: Network; swigConfigAddress?: string } = {},
  ): Promise<PaymentScheduleSummary> => {
    const network = codec.wireNetwork(
      codec.validateNetwork(args.network ?? this.defaultNetwork),
    );
    const query = new URLSearchParams({ network });
    if (args.swigConfigAddress !== undefined)
      query.set(
        'swigConfigAddress',
        codec.validateAddress(args.swigConfigAddress),
      );
    const result = codec.validateObject(
      await this.http.get<unknown>(`${path}/summary?${query}`),
    );
    return {
      activeSchedules: codec.parseU64(result.activeSchedules ?? '0'),
      pendingDuePayments: codec.parseU64(result.pendingDuePayments ?? '0'),
      paidPayments: codec.parseU64(result.paidPayments ?? '0'),
      failedPayments: codec.parseU64(result.failedPayments ?? '0'),
      asOf: codec.validateTimestamp(result.asOf),
    };
  };
}

function parseScheduleFilters(filters: PaymentScheduleFilter[]) {
  const seen = new Set<string>();
  return filters.map((filter) => {
    const keys = Object.keys(filter);
    const key = keys[0];
    if (keys.length !== 1 || !key || seen.has(key))
      throw new Error('Invalid or duplicate schedule filter');
    seen.add(key);
    if (key === 'status' && filter.status !== undefined)
      return { status: codec.wireScheduleStatus(filter.status) };
    if (key === 'swigConfigAddress')
      return {
        swigConfigAddress: codec.validateAddress(filter.swigConfigAddress),
      };
    throw new Error('Invalid schedule filter');
  });
}
function parsePaymentFilters(filters: ScheduledPaymentFilter[]) {
  const seen = new Set<string>();
  return filters.map((filter) => {
    const keys = Object.keys(filter);
    const key = keys[0];
    if (keys.length !== 1 || !key || seen.has(key))
      throw new Error('Invalid or duplicate payment filter');
    seen.add(key);
    if (key === 'status' && filter.status !== undefined)
      return { status: codec.wirePaymentStatus(filter.status) };
    if (key === 'scheduleId')
      return { scheduleId: codec.validateUuid(filter.scheduleId) };
    if (key === 'swigConfigAddress')
      return {
        swigConfigAddress: codec.validateAddress(filter.swigConfigAddress),
      };
    throw new Error('Invalid payment filter');
  });
}
