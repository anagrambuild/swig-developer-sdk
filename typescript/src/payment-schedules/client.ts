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
  ListScheduledPaymentsArgs,
  PaymentSchedule,
  PaymentScheduleFilter,
  PaymentSchedulePage,
  PaymentScheduleSummary,
  ScheduledPaymentFilter,
  ScheduledPaymentPage,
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
    const network = codec.network(args.network ?? this.defaultNetwork);
    const cadence = codec.wireCadence(args.cadence);
    if (args.cadence === 'oneTime' && args.spendingWindowSlots !== undefined)
      throw new Error('One-time payments do not have a spending window');
    const spendingWindowSlots =
      args.cadence === 'oneTime'
        ? undefined
        : codec.amount(args.spendingWindowSlots);
    const firstDueAt = codec.timestamp(args.firstDueAt);
    const endAt =
      args.endAt === undefined ? undefined : codec.timestamp(args.endAt);
    if (endAt && Date.parse(endAt) <= Date.parse(firstDueAt))
      throw new Error('endAt must follow firstDueAt');
    let asset: { nativeSol: object } | { token: { mint: string } };
    switch (args.asset.kind) {
      case 'nativeSol':
        asset = { nativeSol: {} };
        break;
      case 'token':
        asset = { token: { mint: codec.address(args.asset.mint) } };
        break;
      default:
        throw new Error('Unsupported schedule asset');
    }
    const terms = {
      network: codec.wireNetwork(network),
      customerReference: codec.customer(args.customerReference),
      swigConfigAddress: codec.address(args.swigConfigAddress),
      ...asset,
      recipientOwner: codec.address(args.recipientOwner),
      amountBaseUnits: codec.amount(args.amountBaseUnits),
      cadence,
      firstDueAt,
      endAt,
      spendingWindowSlots,
    };
    const result = codec.object(
      await this.http.post<unknown>(path, {
        idempotencyKey: codec.text(args.idempotencyKey),
        terms,
      }),
    );
    const schedule = codec.schedule(result.schedule);
    const returned = schedule.terms;
    if (
      returned.network !== network ||
      returned.customerReference !== args.customerReference ||
      returned.swigConfigAddress !== args.swigConfigAddress ||
      returned.recipientOwner !== args.recipientOwner ||
      returned.amountBaseUnits !== args.amountBaseUnits ||
      returned.cadence !== args.cadence ||
      returned.spendingWindowSlots !== args.spendingWindowSlots ||
      Date.parse(returned.firstDueAt) !== Date.parse(firstDueAt) ||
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
      requiredRoleActions: codec.requiredActions(
        result.requiredRoleActions,
        schedule,
      ),
    };
  };

  activate = async (
    args: ActivatePaymentScheduleArgs,
  ): Promise<PaymentSchedule> => {
    const scheduleId = codec.uuid(args.scheduleId);
    const roleId = codec.integer(args.roleId, 4294967295);
    const result = codec.object(
      await this.http.post<unknown>(`${path}/${scheduleId}/activate`, {
        scheduleId,
        roleId,
        grantTransactionSignature: codec.signature(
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
    const scheduleId = codec.uuid(args.scheduleId);
    const query = new URLSearchParams();
    if (args.upcomingLimit !== undefined)
      query.set(
        'upcomingLimit',
        codec.integer(args.upcomingLimit, 100).toString(),
      );
    const result = codec.object(
      await this.http.get<unknown>(
        `${path}/${scheduleId}${query.size ? `?${query}` : ''}`,
      ),
    );
    const schedule = codec.schedule(result.schedule, scheduleId);
    const upcomingDueDates = codec
      .array(result.upcomingDueDates)
      .map(codec.timestamp);
    if (upcomingDueDates.length > (args.upcomingLimit || 10))
      throw new Error('Too many upcoming dates');
    return { schedule, upcomingDueDates };
  };

  cancel = async (args: {
    scheduleId: string;
  }): Promise<CancelPaymentScheduleResult> => {
    const scheduleId = codec.uuid(args.scheduleId);
    const result = codec.object(
      await this.http.post<unknown>(`${path}/${scheduleId}/cancel`, {
        scheduleId,
      }),
    );
    return {
      schedule: codec.schedule(result.schedule, scheduleId),
      inFlightPaymentId:
        result.inFlightPaymentId == null
          ? undefined
          : codec.uuid(result.inFlightPaymentId),
    };
  };

  /** Explicitly resumes a paused recurring schedule at its next future date. */
  resume = async (args: { scheduleId: string }): Promise<PaymentSchedule> => {
    const scheduleId = codec.uuid(args.scheduleId);
    const result = codec.object(
      await this.http.post<unknown>(`${path}/${scheduleId}/resume`, {
        scheduleId,
      }),
    );
    return codec.schedule(result.schedule, scheduleId);
  };

  list = async (
    args: ListPaymentSchedulesArgs = {},
  ): Promise<PaymentSchedulePage> => {
    const network = codec.network(args.network ?? this.defaultNetwork);
    const filters = scheduleFilters(args.filters ?? []);
    const result = codec.object(
      await this.http.post<unknown>(
        `${path}/list`,
        {
          network: codec.wireNetwork(network),
          filters,
          ...page(args),
        },
        { retry: true },
      ),
    );
    const schedules = codec
      .array(result.schedules)
      .map((value) => codec.schedule(value));
    if (
      schedules.length > (args.pageSize || 25) ||
      schedules.some(
        (item) =>
          item.terms.network !== network ||
          (args.filters ?? []).some((filter) =>
            filter.status !== undefined
              ? item.status !== filter.status
              : item.terms.customerReference !== filter.customerReference,
          ),
      )
    ) {
      throw new Error('Schedule page does not match requested filters');
    }
    return { schedules, nextPageToken: codec.pageToken(result.nextPageToken) };
  };

  payments = async (
    args: ListScheduledPaymentsArgs = {},
  ): Promise<ScheduledPaymentPage> => {
    const filters = paymentFilters(args.filters ?? []);
    const result = codec.object(
      await this.http.post<unknown>(
        '/transaction/api/scheduled-payments/list',
        {
          network: codec.wireNetwork(
            codec.network(args.network ?? this.defaultNetwork),
          ),
          filters,
          ...page(args),
        },
        { retry: true },
      ),
    );
    const payments = codec.array(result.payments).map(codec.payment);
    if (
      payments.length > (args.pageSize || 25) ||
      payments.some((item) =>
        (args.filters ?? []).some((filter) =>
          filter.status !== undefined
            ? item.status !== filter.status
            : filter.scheduleId !== undefined &&
              item.scheduleId !== filter.scheduleId,
        ),
      )
    ) {
      throw new Error('Payment page does not match requested filters');
    }
    return { payments, nextPageToken: codec.pageToken(result.nextPageToken) };
  };

  summary = async (
    args: { network?: Network } = {},
  ): Promise<PaymentScheduleSummary> => {
    const network = codec.wireNetwork(
      codec.network(args.network ?? this.defaultNetwork),
    );
    const result = codec.object(
      await this.http.get<unknown>(`${path}/summary?network=${network}`),
    );
    return {
      activeSchedules: codec.u64(result.activeSchedules ?? '0'),
      peopleWithActiveSchedules: codec.u64(
        result.peopleWithActiveSchedules ?? '0',
      ),
      peopleWhoCanceled: codec.u64(result.peopleWhoCanceled ?? '0'),
      pendingDuePayments: codec.u64(result.pendingDuePayments ?? '0'),
      paidPayments: codec.u64(result.paidPayments ?? '0'),
      failedPayments: codec.u64(result.failedPayments ?? '0'),
      asOf: codec.timestamp(result.asOf),
    };
  };
}

function page(args: { pageSize?: number; pageToken?: string }) {
  return {
    pageSize:
      args.pageSize === undefined
        ? undefined
        : codec.integer(args.pageSize, 100),
    pageToken: codec.pageToken(args.pageToken),
  };
}
function scheduleFilters(filters: PaymentScheduleFilter[]) {
  const seen = new Set<string>();
  return filters.map((filter) => {
    const keys = Object.keys(filter);
    const key = keys[0];
    if (keys.length !== 1 || !key || seen.has(key))
      throw new Error('Invalid or duplicate schedule filter');
    seen.add(key);
    if (key === 'status' && filter.status !== undefined)
      return { status: codec.wireScheduleStatus(filter.status) };
    if (key === 'customerReference')
      return { customerReference: codec.customer(filter.customerReference) };
    throw new Error('Invalid schedule filter');
  });
}
function paymentFilters(filters: ScheduledPaymentFilter[]) {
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
      return { scheduleId: codec.uuid(filter.scheduleId) };
    if (key === 'customerReference')
      return { customerReference: codec.customer(filter.customerReference) };
    throw new Error('Invalid payment filter');
  });
}
