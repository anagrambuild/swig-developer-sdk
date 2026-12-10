use super::prepared::normalize_batch;
use crate::WalletAuthority;
use crate::{
    api::{
        error::ApiConversionError,
        types::{
            authority::WalletAuthority as ApiWalletAuthority,
            prepare::{PrepareOperation as ApiPrepareOperation, PrepareRequest},
        },
    },
    http::HttpError,
    oracle::WRAPPED_SOL_MINT,
    BackendRefusal, OracleQuoteError, OracleQuoteMode, PreparedTransaction, WalletClient,
};
use solana_pubkey::Pubkey;
use thiserror::Error;

#[derive(Clone)]
pub enum PrepareOperation {
    TransferSol {
        destination: Pubkey,
        amount: u64,
    },
    TransferToken {
        mint: Pubkey,
        destination_owner: Pubkey,
        amount: u64,
    },
}

#[derive(Clone)]
pub struct PrepareTransfersArgs {
    pub swig_config_address: Pubkey,
    pub fee_payer: Pubkey,
    pub requester_authority: WalletAuthority,
    pub operations: Vec<PrepareOperation>,
    pub oracle_quote: OracleQuoteMode,
}

#[derive(Debug, Error)]
pub enum PrepareTransfersError {
    #[error("invalid input: {0}")]
    InvalidInput(&'static str),

    #[error("authentication failed")]
    AuthenticationFailed,

    #[error("permission denied")]
    PermissionDenied,

    #[error("service unavailable")]
    ServiceUnavailable,

    #[error("request timed out")]
    RequestTimedOut,

    #[error("request could not be completed")]
    RequestFailed,

    #[error("invalid response: {0}")]
    InvalidResponse(&'static str),

    #[error("unexpected service failure")]
    UnexpectedServiceFailure,

    #[error("request refused: {0}")]
    Refused(BackendRefusal),

    #[error(transparent)]
    OracleQuote(OracleQuoteError),
}

impl WalletClient {
    /// Prepares an ordered set of transfer operations. A role with an oracle USD limit gets a
    /// fresh quote attached unless `oracle_quote` is `Defer`.
    pub async fn prepare_transfers(
        &self,
        args: PrepareTransfersArgs,
    ) -> Result<PreparedTransaction, PrepareTransfersError> {
        if args.operations.is_empty() {
            return Err(PrepareTransfersError::InvalidInput(
                "operations must not be empty",
            ));
        }
        if args.operations.iter().any(|operation| match operation {
            PrepareOperation::TransferSol { amount, .. }
            | PrepareOperation::TransferToken { amount, .. } => *amount == 0,
        }) {
            return Err(PrepareTransfersError::InvalidInput(
                "amount must be greater than zero",
            ));
        }
        if matches!(args.requester_authority, WalletAuthority::Secp256k1 { .. }) {
            return Err(PrepareTransfersError::InvalidInput(
                "unsupported requester authority",
            ));
        }
        let swig_config_address = args.swig_config_address;
        let debited_mints: Vec<Pubkey> = args
            .operations
            .iter()
            .map(|operation| match operation {
                PrepareOperation::TransferSol { .. } => WRAPPED_SOL_MINT,
                PrepareOperation::TransferToken { mint, .. } => *mint,
            })
            .collect();
        let body = PrepareRequest {
            network: self.network.into(),
            swig_address: swig_config_address,
            fee_payer: args.fee_payer,
            requester_authority: ApiWalletAuthority::try_from(args.requester_authority).map_err(
                |ApiConversionError::Invalid(message)| PrepareTransfersError::InvalidInput(message),
            )?,
            operations: args
                .operations
                .into_iter()
                .map(|operation| match operation {
                    PrepareOperation::TransferSol {
                        destination,
                        amount,
                    } => ApiPrepareOperation::TransferSol {
                        destination,
                        lamports: amount,
                    },
                    PrepareOperation::TransferToken {
                        mint,
                        destination_owner,
                        amount,
                    } => ApiPrepareOperation::TransferToken {
                        mint,
                        destination_owner,
                        amount,
                    },
                })
                .collect(),
        };
        let batch = crate::api::prepare_transfers::prepare_transfers(&self.http, body)
            .await
            .map_err(|error| match error {
                HttpError::InvalidUrl | HttpError::RequestFailed => {
                    PrepareTransfersError::RequestFailed
                }
                HttpError::InvalidResponse(message) => {
                    PrepareTransfersError::InvalidResponse(message)
                }
                HttpError::Timeout => PrepareTransfersError::RequestTimedOut,
                HttpError::ResponseTooLarge => {
                    PrepareTransfersError::InvalidResponse("response exceeds size limit")
                }
                HttpError::Unauthenticated => PrepareTransfersError::AuthenticationFailed,
                HttpError::PermissionDenied => PrepareTransfersError::PermissionDenied,
                HttpError::InvalidArgument => {
                    PrepareTransfersError::InvalidInput("service rejected the request")
                }
                HttpError::Unavailable => PrepareTransfersError::ServiceUnavailable,
                HttpError::Refused(reason) => PrepareTransfersError::Refused(reason),
                HttpError::NotFound
                | HttpError::AlreadyExists
                | HttpError::FailedPrecondition
                | HttpError::Aborted
                | HttpError::ResourceExhausted
                | HttpError::UnexpectedStatus(_) => PrepareTransfersError::UnexpectedServiceFailure,
            })?;
        let prepared = normalize_batch(batch, Some(swig_config_address), self.network).map_err(
            |ApiConversionError::Invalid(message)| PrepareTransfersError::InvalidResponse(message),
        )?;
        self.quote_prepared(prepared, args.oracle_quote, &debited_mints)
            .await
            .map_err(PrepareTransfersError::OracleQuote)
    }
}
