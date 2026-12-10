use std::error::Error;

use reqwest::Response;
use serde_json::{json, Value};
use solana_pubkey::Pubkey;

use super::GetOracleQuoteError;
use crate::{
    hosted_support::{config, queue, response},
    http::HttpError,
    oracle_test_support::{quote_args, reference_response},
    GetOracleQuoteArgs, Network, WalletClient,
};

/// Envoy returns a REST error as its HTTP status and the gRPC status body with
/// `error_code` prepended (dev-portal backend/envoy/tests/error_codes_test.lua).
async fn envoy_error(
    status: u16,
    body: &'static str,
) -> Result<GetOracleQuoteError, Box<dyn Error>> {
    let response: Response = http::Response::builder().status(status).body(body)?.into();
    let client = WalletClient::new(config())?;
    queue(&client.http, vec![Ok(response)])?;
    let error = client
        .get_oracle_quote(quote_args())
        .await
        .err()
        .ok_or("expected a failure")?;
    assert_eq!(
        client
            .http
            .test
            .lock()
            .map_err(|_| "test transport")?
            .requests
            .len(),
        1
    );
    Ok(error)
}

#[tokio::test]
async fn requests_a_quote_for_the_writable_accounts_on_the_client_network(
) -> Result<(), Box<dyn Error>> {
    for (network, name, body) in [
        (Network::Devnet, "NETWORK_DEVNET", reference_response()?),
        (
            Network::Mainnet,
            "NETWORK_MAINNET",
            json!({"data": reference_response()?}),
        ),
    ] {
        let mut config = config();
        config.network = network;
        let client = WalletClient::new(config)?;
        queue(&client.http, vec![Ok(response(200, body))])?;

        let quote = client.get_oracle_quote(quote_args()).await?;

        assert_eq!(quote.slot, 400_000_000);
        let transport = client.http.test.lock().map_err(|_| "test transport")?;
        let [request] = transport.requests.as_slice() else {
            return Err("expected one request".into());
        };
        assert_eq!(request.method(), reqwest::Method::POST);
        assert_eq!(request.url().path(), "/wallet/api/oracle/quotes");
        assert_eq!(
            request
                .headers()
                .get("authorization")
                .ok_or("authorization")?,
            "Bearer test-only-api-key"
        );
        let body = request
            .body()
            .and_then(|body| body.as_bytes())
            .ok_or("request body")?;
        assert_eq!(
            serde_json::from_slice::<Value>(body)?,
            json!({
                "network": name,
                "swigConfigAddress": Pubkey::new_from_array([1; 32]).to_string(),
                "writableAccounts": [
                    Pubkey::new_from_array([1; 32]).to_string(),
                    Pubkey::new_from_array([2; 32]).to_string(),
                ],
            })
        );
    }
    Ok(())
}

#[tokio::test]
async fn names_the_quote_endpoint_failures_a_developer_acts_on() -> Result<(), Box<dyn Error>> {
    assert!(matches!(
        envoy_error(
            403,
            r#"{"error_code":"HTTP_403","code":7,"message":"oracle quotes require a Pro, Ultra, or Enterprise plan","details":[]}"#
        )
        .await?,
        GetOracleQuoteError::PlanRequired
    ));
    assert!(matches!(
        envoy_error(
            400,
            r#"{"error_code":"HTTP_400","code":9,"message":"oracle quotes are available on devnet only","details":[]}"#
        )
        .await?,
        GetOracleQuoteError::NotAvailable
    ));
    assert!(matches!(
        envoy_error(
            400,
            r#"{"error_code":"HTTP_400","code":3,"message":"writable_accounts must hold valid addresses","details":[]}"#
        )
        .await?,
        GetOracleQuoteError::InvalidRequest
    ));
    assert!(matches!(
        envoy_error(
            429,
            r#"{"error_code":"HTTP_429","code":8,"message":"rate limited","details":[]}"#
        )
        .await?,
        GetOracleQuoteError::RateLimited
    ));
    assert!(matches!(
        envoy_error(
            503,
            r#"{"error_code":"HTTP_503","code":14,"message":"failed to load USD prices","details":[]}"#
        )
        .await?,
        GetOracleQuoteError::ServiceUnavailable
    ));
    assert!(matches!(
        envoy_error(
            401,
            r#"{"error_code":"HTTP_401","code":16,"message":"unauthenticated","details":[]}"#
        )
        .await?,
        GetOracleQuoteError::AuthenticationFailed
    ));
    assert!(matches!(
        envoy_error(
            404,
            r#"{"error_code":"HTTP_404","code":5,"message":"not found","details":[]}"#
        )
        .await?,
        GetOracleQuoteError::UnexpectedServiceFailure
    ));

    let client = WalletClient::new(config())?;
    queue(&client.http, vec![Err(HttpError::Timeout)])?;
    assert!(matches!(
        client.get_oracle_quote(quote_args()).await,
        Err(GetOracleQuoteError::RequestTimedOut)
    ));
    Ok(())
}

#[tokio::test]
async fn refuses_a_request_the_endpoint_would_refuse_before_sending_it(
) -> Result<(), Box<dyn Error>> {
    let accounts = |count| GetOracleQuoteArgs {
        writable_accounts: vec![Pubkey::new_from_array([2; 32]); count],
        ..quote_args()
    };
    for count in [0, 101] {
        let client = WalletClient::new(config())?;

        let result = client.get_oracle_quote(accounts(count)).await;

        assert!(matches!(
            result,
            Err(GetOracleQuoteError::InvalidInput(
                "an oracle quote prices 1 to 100 writable accounts"
            ))
        ));
        assert!(client
            .http
            .test
            .lock()
            .map_err(|_| "test transport")?
            .requests
            .is_empty());
    }

    let client = WalletClient::new(config())?;
    queue(&client.http, vec![Ok(response(200, reference_response()?))])?;
    client.get_oracle_quote(accounts(100)).await?;
    Ok(())
}
