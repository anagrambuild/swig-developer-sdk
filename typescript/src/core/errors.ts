/**
 * Backend refusals whose message starts with `<reason>: `. The reason, upper-cased, becomes the
 * error code, e.g. DEVELOPER_SIGNER_UNSET.
 */
const BACKEND_REFUSAL_REASONS = [
  'oracle_limit_mainnet_unsupported',
  'oracle_limit_participant_set_unsupported',
  'oracle_limit_operation_unsupported',
  'developer_account_missing',
  'developer_tier_insufficient',
  'developer_account_expired',
  'developer_signer_unset',
];

export class SwigDeveloperSdkError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number,
    public readonly details?: unknown,
    /** The backend's gRPC status code, when the gateway reports one in the body. */
    public readonly grpcCode?: number,
  ) {
    super(message);
    this.name = 'SwigDeveloperSdkError';
  }

  static fromResponse(response: Response, body?: unknown) {
    const errorBody = isRecord(body) ? body : undefined;
    const nestedError = isRecord(errorBody?.error)
      ? errorBody.error
      : undefined;

    if (nestedError) {
      return new SwigDeveloperSdkError(
        optionalString(nestedError.message) ??
          `Request failed with status ${response.status}`,
        optionalString(nestedError.code) ?? `HTTP_${response.status}`,
        response.status,
        nestedError.details ?? errorBody,
        optionalInteger(nestedError.code),
      );
    }

    const message = optionalString(errorBody?.message);
    return new SwigDeveloperSdkError(
      message ?? `Request failed with status ${response.status}`,
      optionalString(errorBody?.code) ??
        refusalCode(message) ??
        `HTTP_${response.status}`,
      response.status,
      errorBody?.details ?? body,
      optionalInteger(errorBody?.code),
    );
  }

  static fromException(error: unknown) {
    if (error instanceof SwigDeveloperSdkError) {
      return error;
    }

    if (error instanceof Error) {
      return new SwigDeveloperSdkError(error.message, 'NETWORK_ERROR', 0);
    }

    return new SwigDeveloperSdkError(
      'An unknown error occurred',
      'UNKNOWN_ERROR',
      0,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function refusalCode(message: string | undefined): string | undefined {
  return BACKEND_REFUSAL_REASONS.find((reason) =>
    message?.startsWith(`${reason}: `),
  )?.toUpperCase();
}

function optionalInteger(value: unknown): number | undefined {
  return Number.isInteger(value) ? (value as number) : undefined;
}
