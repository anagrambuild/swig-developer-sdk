import { SwigDeveloperSdkError, type HttpClient } from '../core/index.js';
import type { Network } from '../types/index.js';
import { toProtoNetwork } from '../wallets/normalizers.js';
import { parseOracleQuote, type OracleQuote } from './quote.js';

export interface GetOracleQuoteArgs {
  swigConfigAddress: string;
  /** The SignV2's writable accounts; the service prices the wallet and its token accounts. */
  writableAccounts: string[];
  network?: Network;
}

const GRPC_INVALID_ARGUMENT = 3;
const GRPC_FAILED_PRECONDITION = 9;

export class OracleClient {
  constructor(
    private readonly http: HttpClient,
    private readonly defaultNetwork?: Network,
  ) {}

  getQuote = async (args: GetOracleQuoteArgs): Promise<OracleQuote> => {
    const network = args.network ?? this.defaultNetwork;
    if (!network) throw new Error('network is required for an oracle quote');
    if (args.writableAccounts.length < 1 || args.writableAccounts.length > 100)
      throw new Error('an oracle quote prices 1 to 100 writable accounts');
    let response: unknown;
    try {
      response = await this.http.post<unknown>('/wallet/api/oracle/quotes', {
        network: toProtoNetwork(network),
        swigConfigAddress: args.swigConfigAddress,
        writableAccounts: args.writableAccounts,
      });
    } catch (error) {
      throw quoteError(error);
    }
    return parseOracleQuote(response);
  };
}

function quoteError(error: unknown): unknown {
  if (!(error instanceof SwigDeveloperSdkError)) return error;
  const code =
    error.statusCode === 403
      ? 'ORACLE_PLAN_REQUIRED'
      : error.statusCode === 429
        ? 'ORACLE_QUOTE_RATE_LIMITED'
        : error.statusCode === 503
          ? 'ORACLE_QUOTE_UNAVAILABLE'
          : error.grpcCode === GRPC_FAILED_PRECONDITION
            ? 'ORACLE_QUOTE_NOT_AVAILABLE'
            : error.grpcCode === GRPC_INVALID_ARGUMENT
              ? 'ORACLE_QUOTE_INVALID_REQUEST'
              : undefined;
  return code
    ? new SwigDeveloperSdkError(
        error.message,
        code,
        error.statusCode,
        error.details,
        error.grpcCode,
      )
    : error;
}
