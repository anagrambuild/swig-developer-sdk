use std::error::Error;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use solana_pubkey::Pubkey;

use crate::{api::types::oracle::CreateOracleQuoteResponse, GetOracleQuoteArgs, OracleQuote};

/// swig-wallet's reference quote, as `POST /wallet/api/oracle/quotes` returns it.
pub(crate) const REFERENCE_RESPONSE: &str =
    include_str!("../../../../test-fixtures/oracle/quote-response-reference.json");

pub(crate) fn reference_response() -> Result<Value, Box<dyn Error>> {
    Ok(serde_json::from_str(REFERENCE_RESPONSE)?)
}

pub(crate) fn reference_quote() -> Result<OracleQuote, Box<dyn Error>> {
    let response: CreateOracleQuoteResponse = serde_json::from_str(REFERENCE_RESPONSE)?;
    Ok(OracleQuote::try_from(response)?)
}

pub(crate) fn reference_instruction_data() -> Result<Vec<u8>, Box<dyn Error>> {
    let response = reference_response()?;
    let data = response["instructionData"]
        .as_str()
        .ok_or("instructionData")?;
    Ok(STANDARD.decode(data)?)
}

pub(crate) fn quote_args() -> GetOracleQuoteArgs {
    GetOracleQuoteArgs {
        swig_config_address: Pubkey::new_from_array([1; 32]),
        writable_accounts: vec![
            Pubkey::new_from_array([1; 32]),
            Pubkey::new_from_array([2; 32]),
        ],
    }
}
