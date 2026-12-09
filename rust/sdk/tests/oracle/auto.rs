use std::error::Error;

use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::Response;
use serde_json::{json, Value};
use solana_message::{legacy, VersionedMessage};
use solana_pubkey::Pubkey;
use solana_signature::Signature;
use solana_transaction::versioned::VersionedTransaction;

use super::{OracleQuoteError, OracleQuoteMode, RefreshOracleQuoteError};
use crate::{
    hosted_support::{config, queue, response},
    oracle_test_support::reference_response,
    AccountMeta, BackendRefusal, GetOracleQuoteError, Instruction, Network, OracleQuoteRequirement,
    PrepareOperation, PrepareSwapArgs, PrepareSwapError, PrepareTransactionArgs,
    PrepareTransferSolArgs, PrepareTransferSolError, PrepareTransferTokenArgs,
    PrepareTransferTokenError, PrepareTransfersArgs, PrepareTransfersError, PreparedTransaction,
    RecentBlockhash, WalletAuthority, WalletClient,
};

const SWIG: Pubkey = Pubkey::from_str_const("swigypWHEksbC64pWKwah1WTeh9JXwx8H1rJHLdbQMB");
const ED25519: Pubkey = Pubkey::from_str_const("Ed25519SigVerify111111111111111111111111111");
const INSTRUCTIONS_SYSVAR: Pubkey =
    Pubkey::from_str_const("Sysvar1nstructions1111111111111111111111111");
const WSOL: Pubkey = Pubkey::from_str_const("So11111111111111111111111111111111111111112");
// The reference quote prices wrapped SOL, USDC and BONK.
const USDC: Pubkey = Pubkey::from_str_const("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const UNPRICED: Pubkey = Pubkey::new_from_array([9; 32]);
const FEE_PAYER: Pubkey = Pubkey::new_from_array([1; 32]);
const REQUESTER: Pubkey = Pubkey::new_from_array([2; 32]);
const CONFIG: Pubkey = Pubkey::new_from_array([3; 32]);
const WALLET: Pubkey = Pubkey::new_from_array([4; 32]);
const RECIPIENT: Pubkey = Pubkey::new_from_array([5; 32]);
const DEVELOPER_ACCOUNT: Pubkey = Pubkey::new_from_array([6; 32]);
const DEVELOPER_SIGNER: Pubkey = Pubkey::new_from_array([7; 32]);
const QUOTE_PATH: &str = "/wallet/api/oracle/quotes";

/// The backend's SignV2 for an oracle-limited role ends with the instructions sysvar, the
/// Developer Account and the developer signer.
fn unsigned() -> VersionedTransaction {
    let sign_v2 = Instruction {
        program_id: SWIG,
        accounts: vec![
            AccountMeta::new(CONFIG, false),
            AccountMeta::new(WALLET, false),
            AccountMeta::new_readonly(REQUESTER, true),
            AccountMeta::new_readonly(INSTRUCTIONS_SYSVAR, false),
            AccountMeta::new_readonly(DEVELOPER_ACCOUNT, false),
            AccountMeta::new_readonly(DEVELOPER_SIGNER, true),
        ],
        data: vec![11, 0, 1],
    };
    let message = legacy::Message::new_with_blockhash(
        &[sign_v2],
        Some(&FEE_PAYER),
        &RecentBlockhash::new_from_array([8; 32]),
    );
    VersionedTransaction {
        signatures: vec![Signature::default(); usize::from(message.header.num_required_signatures)],
        message: VersionedMessage::Legacy(message),
    }
}

fn requirement() -> OracleQuoteRequirement {
    OracleQuoteRequirement {
        swig_config_address: CONFIG,
        writable_accounts: vec![CONFIG, WALLET],
        developer_account: DEVELOPER_ACCOUNT,
        developer_signer: DEVELOPER_SIGNER,
    }
}

fn requirement_json() -> Value {
    json!({
        "swigConfigAddress": CONFIG.to_string(),
        "writableAccounts": [CONFIG.to_string(), WALLET.to_string()],
        "developerAccount": DEVELOPER_ACCOUNT.to_string(),
        "developerSigner": DEVELOPER_SIGNER.to_string(),
    })
}

fn prepared_json(requirement: Value) -> Result<Value, Box<dyn Error>> {
    Ok(json!({
        "transaction": STANDARD.encode(bincode::serialize(&unsigned())?),
        "network": "NETWORK_DEVNET",
        "signatureRequests": [],
        "oracleQuoteRequirement": requirement,
    }))
}

/// A devnet client whose transport answers with these responses in order.
fn backend(responses: Vec<Response>) -> Result<WalletClient, Box<dyn Error>> {
    let client = WalletClient::new(config())?;
    queue(&client.http, responses.into_iter().map(Ok).collect())?;
    Ok(client)
}

fn quoted_backend(prepared: Value) -> Result<WalletClient, Box<dyn Error>> {
    backend(vec![
        response(200, prepared),
        response(200, reference_response()?),
    ])
}

fn envoy_error(status: u16, body: String) -> Result<Response, Box<dyn Error>> {
    Ok(http::Response::builder().status(status).body(body)?.into())
}

fn paths(client: &WalletClient) -> Result<Vec<String>, Box<dyn Error>> {
    let transport = client.http.test.lock().map_err(|_| "test transport")?;
    Ok(transport
        .requests
        .iter()
        .map(|request| request.url().path().to_owned())
        .collect())
}

fn request_body(client: &WalletClient, index: usize) -> Result<Value, Box<dyn Error>> {
    let transport = client.http.test.lock().map_err(|_| "test transport")?;
    let body = transport
        .requests
        .get(index)
        .and_then(|request| request.body())
        .and_then(|body| body.as_bytes())
        .ok_or("request body")?;
    Ok(serde_json::from_slice(body)?)
}

fn programs(prepared: &PreparedTransaction) -> Option<Vec<Pubkey>> {
    let message = &prepared.transaction.message;
    message
        .instructions()
        .iter()
        .map(|instruction| {
            message
                .static_account_keys()
                .get(usize::from(instruction.program_id_index))
                .copied()
        })
        .collect()
}

fn quote_slot(prepared: &PreparedTransaction) -> Option<u64> {
    prepared.oracle_quote.as_ref().map(|quote| quote.slot)
}

fn requester() -> WalletAuthority {
    WalletAuthority::Ed25519 {
        public_key: REQUESTER,
    }
}

fn sol_transfer(oracle_quote: OracleQuoteMode) -> PrepareTransferSolArgs {
    PrepareTransferSolArgs {
        swig_config_address: CONFIG,
        fee_payer: FEE_PAYER,
        destination: RECIPIENT,
        amount: 1_000_000,
        requester_authority: requester(),
        oracle_quote,
    }
}

fn token_transfer(mint: Pubkey) -> PrepareTransferTokenArgs {
    PrepareTransferTokenArgs {
        swig_config_address: CONFIG,
        fee_payer: FEE_PAYER,
        mint,
        destination_owner: RECIPIENT,
        amount: 1,
        requester_authority: requester(),
        oracle_quote: OracleQuoteMode::Auto,
    }
}

fn batch(operations: Vec<PrepareOperation>) -> PrepareTransfersArgs {
    PrepareTransfersArgs {
        swig_config_address: CONFIG,
        fee_payer: FEE_PAYER,
        requester_authority: requester(),
        operations,
        oracle_quote: OracleQuoteMode::Auto,
    }
}

#[tokio::test]
async fn a_spend_by_an_oracle_limited_role_comes_back_with_a_fresh_quote_attached(
) -> Result<(), Box<dyn Error>> {
    let client = quoted_backend(prepared_json(requirement_json())?)?;

    let result = client
        .prepare_transfer_sol(sol_transfer(OracleQuoteMode::default()))
        .await?;

    assert_eq!(paths(&client)?, ["/transaction/transfer/sol", QUOTE_PATH]);
    assert_eq!(
        request_body(&client, 1)?,
        json!({
            "network": "NETWORK_DEVNET",
            "swigConfigAddress": CONFIG.to_string(),
            "writableAccounts": [CONFIG.to_string(), WALLET.to_string()],
        })
    );
    assert_eq!(result.oracle_quote_requirement, Some(requirement()));
    assert_eq!(quote_slot(&result), Some(400_000_000));
    assert_eq!(programs(&result), Some(vec![ED25519, SWIG]));
    assert!(result
        .transaction
        .signatures
        .iter()
        .all(|signature| *signature == Signature::default()));
    Ok(())
}

#[tokio::test]
async fn defer_or_a_role_without_an_oracle_limit_makes_no_quote_request(
) -> Result<(), Box<dyn Error>> {
    for (requirement, mode, kept) in [
        (
            requirement_json(),
            OracleQuoteMode::Defer,
            Some(requirement()),
        ),
        (Value::Null, OracleQuoteMode::Auto, None),
    ] {
        let client = backend(vec![response(200, prepared_json(requirement)?)])?;

        let result = client.prepare_transfer_sol(sol_transfer(mode)).await?;

        assert_eq!(paths(&client)?, ["/transaction/transfer/sol"]);
        assert_eq!(result.transaction, unsigned());
        assert!(result.oracle_quote.is_none());
        // A deferred spend keeps the requirement for refresh_oracle_quote.
        assert_eq!(result.oracle_quote_requirement, kept);
    }
    Ok(())
}

#[tokio::test]
async fn a_token_the_quote_does_not_price_is_refused_with_the_quoted_transaction_kept(
) -> Result<(), Box<dyn Error>> {
    let client = quoted_backend(prepared_json(requirement_json())?)?;

    let error = client
        .prepare_transfer_token(token_transfer(UNPRICED))
        .await
        .err()
        .ok_or("expected a failure")?;

    assert_eq!(
        paths(&client)?,
        ["/transaction/transfer/spl-token", QUOTE_PATH]
    );
    assert_eq!(
        error.to_string(),
        format!("the oracle quote does not price {UNPRICED}, so the spend would fail on chain")
    );
    match error {
        PrepareTransferTokenError::OracleQuote(OracleQuoteError::MintNotQuoted {
            prepared,
            mint,
        }) => {
            assert_eq!(mint, UNPRICED);
            assert_eq!(quote_slot(&prepared), Some(400_000_000));
            assert_eq!(programs(&prepared), Some(vec![ED25519, SWIG]));
        }
        other => return Err(format!("unexpected error: {other:?}").into()),
    }

    let client = quoted_backend(prepared_json(requirement_json())?)?;
    let priced = client.prepare_transfer_token(token_transfer(USDC)).await?;
    assert_eq!(quote_slot(&priced), Some(400_000_000));
    Ok(())
}

#[tokio::test]
async fn a_quote_outage_keeps_the_prepared_transaction_for_a_later_refresh(
) -> Result<(), Box<dyn Error>> {
    let client = backend(vec![
        response(200, prepared_json(requirement_json())?),
        envoy_error(
            503,
            r#"{"error_code":"HTTP_503","code":14,"message":"failed to load USD prices","details":[]}"#
                .to_owned(),
        )?,
    ])?;

    let error = client
        .prepare_transfer_sol(sol_transfer(OracleQuoteMode::Auto))
        .await
        .err()
        .ok_or("expected a failure")?;

    assert_eq!(paths(&client)?, ["/transaction/transfer/sol", QUOTE_PATH]);
    // The cause stays the error's source.
    assert_eq!(
        error.source().map(ToString::to_string).as_deref(),
        Some("service unavailable")
    );
    let prepared = match error {
        PrepareTransferSolError::OracleQuote(OracleQuoteError::Failed {
            prepared,
            cause: RefreshOracleQuoteError::Quote(GetOracleQuoteError::ServiceUnavailable),
        }) => prepared,
        other => return Err(format!("unexpected error: {other:?}").into()),
    };
    assert_eq!(prepared.transaction, unsigned());
    assert_eq!(prepared.oracle_quote_requirement, Some(requirement()));
    assert!(prepared.oracle_quote.is_none());

    queue(
        &client.http,
        vec![
            Ok(response(200, reference_response()?)),
            Ok(response(200, reference_response()?)),
        ],
    )?;
    let refreshed = client.refresh_oracle_quote(&prepared).await?;
    assert_eq!(quote_slot(&refreshed), Some(400_000_000));
    assert_eq!(programs(&refreshed), Some(vec![ED25519, SWIG]));
    // A second refresh replaces the quote rather than adding another.
    let again = client.refresh_oracle_quote(&refreshed).await?;
    assert_eq!(programs(&again), Some(vec![ED25519, SWIG]));
    assert_eq!(paths(&client)?.len(), 4);
    Ok(())
}

#[tokio::test]
async fn a_refresh_quotes_on_the_prepared_network_and_needs_a_requirement(
) -> Result<(), Box<dyn Error>> {
    let mut config = config();
    config.network = Network::Mainnet;
    let client = WalletClient::new(config)?;
    let prepared = PreparedTransaction {
        transaction: unsigned(),
        wallet: None,
        expires_at: None,
        network: Some(Network::Devnet),
        recent_blockhash: None,
        signature_requests: vec![],
        participant_set_approval_plan: None,
        oracle_quote_requirement: Some(requirement()),
        oracle_quote: None,
    };
    queue(&client.http, vec![Ok(response(200, reference_response()?))])?;

    client.refresh_oracle_quote(&prepared).await?;

    assert_eq!(request_body(&client, 0)?["network"], "NETWORK_DEVNET");
    let unlimited = PreparedTransaction {
        oracle_quote_requirement: None,
        ..prepared
    };
    assert!(matches!(
        client.refresh_oracle_quote(&unlimited).await,
        Err(RefreshOracleQuoteError::RequirementMissing)
    ));
    assert_eq!(paths(&client)?, [QUOTE_PATH]);
    Ok(())
}

#[tokio::test]
async fn a_refusal_body_becomes_the_typed_reason_on_every_endpoint() -> Result<(), Box<dyn Error>> {
    let refusal = |message: &str| {
        envoy_error(
            400,
            format!(r#"{{"error_code":"HTTP_400","code":9,"message":"{message}","details":[]}}"#),
        )
    };
    let client = backend(vec![
        refusal("developer_signer_unset: register a developer signer for the Developer Account in the dashboard")?,
        refusal("oracle_limit_operation_unsupported: swaps cannot spend from an oracle USD limit yet")?,
    ])?;

    let transfer = client
        .prepare_transfer_sol(sol_transfer(OracleQuoteMode::Auto))
        .await;
    let swap = client
        .prepare_swap(PrepareSwapArgs {
            swig_config_address: CONFIG,
            fee_payer: FEE_PAYER,
            requester_authority: requester(),
            input_mint: USDC,
            output_mint: WSOL,
            amount: 1,
            options: None,
        })
        .await;

    let error = transfer.err().ok_or("expected a refused transfer")?;
    assert!(matches!(
        error,
        PrepareTransferSolError::Refused(BackendRefusal::DeveloperSignerUnset)
    ));
    assert_eq!(
        error.to_string(),
        "request refused: register a developer signer for the Developer Account in the dashboard"
    );
    assert!(matches!(
        swap,
        Err(PrepareSwapError::Refused(
            BackendRefusal::OracleLimitOperationUnsupported
        ))
    ));
    assert_eq!(paths(&client)?.len(), 2);
    Ok(())
}

#[tokio::test]
async fn an_invalid_quote_requirement_is_refused() -> Result<(), Box<dyn Error>> {
    const MALFORMED: &str = "malformed prepared transaction";
    const ACCOUNTS: &str = "oracle quote requirement must list 1 to 100 writable accounts";
    let with = |field: &str, value: Value| {
        let mut requirement = requirement_json();
        requirement[field] = value;
        requirement
    };
    let too_many = vec![WALLET.to_string(); 101];
    for (requirement, expected) in [
        (with("developerSigner", json!("not-a-key")), MALFORMED),
        (
            with("writableAccounts", json!([CONFIG.to_string(), "not-a-key"])),
            MALFORMED,
        ),
        (with("developerAccount", Value::Null), MALFORMED),
        (json!("nope"), MALFORMED),
        // Serde would read a struct from a positional array.
        (
            json!([
                CONFIG.to_string(),
                [WALLET.to_string()],
                DEVELOPER_ACCOUNT.to_string(),
                DEVELOPER_SIGNER.to_string(),
            ]),
            MALFORMED,
        ),
        (with("writableAccounts", json!([])), ACCOUNTS),
        (with("writableAccounts", json!(too_many)), ACCOUNTS),
    ] {
        let client = backend(vec![response(200, prepared_json(requirement)?)])?;

        let result = client
            .prepare_transfer_sol(sol_transfer(OracleQuoteMode::Auto))
            .await;

        assert!(
            matches!(result, Err(PrepareTransferSolError::InvalidResponse(message)) if message == expected)
        );
        assert_eq!(paths(&client)?, ["/transaction/transfer/sol"]);
    }

    // The snake_case spelling reads the same, as elsewhere in a prepared transaction.
    let mut snake_case = prepared_json(Value::Null)?;
    if let Some(fields) = snake_case.as_object_mut() {
        fields.remove("oracleQuoteRequirement");
        fields.insert(
            "oracle_quote_requirement".to_owned(),
            json!({
                "swig_config_address": CONFIG.to_string(),
                "writable_accounts": [CONFIG.to_string(), WALLET.to_string()],
                "developer_account": DEVELOPER_ACCOUNT.to_string(),
                "developer_signer": DEVELOPER_SIGNER.to_string(),
            }),
        );
    }
    let client = quoted_backend(snake_case)?;
    let result = client
        .prepare_transfer_sol(sol_transfer(OracleQuoteMode::Auto))
        .await?;
    assert_eq!(result.oracle_quote_requirement, Some(requirement()));
    Ok(())
}

#[tokio::test]
async fn a_batch_is_quoted_and_checks_the_mint_of_every_operation() -> Result<(), Box<dyn Error>> {
    let sol = PrepareOperation::TransferSol {
        destination: RECIPIENT,
        amount: 1,
    };
    let token = |mint| PrepareOperation::TransferToken {
        mint,
        destination_owner: RECIPIENT,
        amount: 1,
    };
    let batch_json = || -> Result<Value, Box<dyn Error>> {
        Ok(json!({
            "network": "NETWORK_DEVNET",
            "transactions": [prepared_json(requirement_json())?],
        }))
    };

    let client = quoted_backend(batch_json()?)?;
    let result = client
        .prepare_transfers(batch(vec![sol.clone(), token(USDC)]))
        .await?;
    assert_eq!(paths(&client)?, ["/transaction/prepare/batch", QUOTE_PATH]);
    assert_eq!(quote_slot(&result), Some(400_000_000));
    assert_eq!(programs(&result), Some(vec![ED25519, SWIG]));

    let client = quoted_backend(batch_json()?)?;
    let error = client
        .prepare_transfers(batch(vec![sol, token(USDC), token(UNPRICED)]))
        .await
        .err()
        .ok_or("expected a failure")?;
    match error {
        PrepareTransfersError::OracleQuote(OracleQuoteError::MintNotQuoted { prepared, mint }) => {
            assert_eq!(mint, UNPRICED);
            assert_eq!(quote_slot(&prepared), Some(400_000_000));
        }
        other => return Err(format!("unexpected error: {other:?}").into()),
    }
    Ok(())
}

#[tokio::test]
async fn a_custom_transaction_is_quoted_without_a_mint_check() -> Result<(), Box<dyn Error>> {
    let client = quoted_backend(prepared_json(requirement_json())?)?;

    let result = client
        .prepare_transaction(PrepareTransactionArgs {
            swig_config_address: CONFIG,
            fee_payer: FEE_PAYER,
            requester_authority: requester(),
            instructions: vec![Instruction {
                program_id: Pubkey::new_from_array([10; 32]),
                accounts: vec![AccountMeta::new(RECIPIENT, false)],
                data: vec![1],
            }],
            address_lookup_table_accounts: vec![],
            oracle_quote: OracleQuoteMode::Auto,
        })
        .await?;

    assert_eq!(paths(&client)?, ["/transaction/prepare/custom", QUOTE_PATH]);
    assert_eq!(quote_slot(&result), Some(400_000_000));
    Ok(())
}
