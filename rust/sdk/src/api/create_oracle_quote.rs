use serde_json::Value;

use crate::{
    api::types::oracle::{CreateOracleQuoteRequest, CreateOracleQuoteResponse},
    http::{HttpClient, HttpError},
};

pub(crate) async fn create_oracle_quote(
    http: &HttpClient,
    request: CreateOracleQuoteRequest,
) -> Result<CreateOracleQuoteResponse, HttpError> {
    let body = serde_json::to_vec(&request).map_err(|_| HttpError::RequestFailed)?;
    let bytes = http.post("/wallet/api/oracle/quotes", body).await?;
    decode_response(&bytes)
}

fn decode_response(bytes: &[u8]) -> Result<CreateOracleQuoteResponse, HttpError> {
    let mut payload: Value = serde_json::from_slice(bytes)
        .map_err(|_| HttpError::InvalidResponse("malformed quote response"))?;
    if let Value::Object(fields) = &mut payload {
        if let Some(data) = fields.remove("data") {
            payload = data;
        }
    }
    // Serde also reads a struct from a positional array.
    if !payload.is_object() {
        return Err(HttpError::InvalidResponse("malformed quote response"));
    }
    serde_json::from_value(payload)
        .map_err(|_| HttpError::InvalidResponse("malformed quote response"))
}
