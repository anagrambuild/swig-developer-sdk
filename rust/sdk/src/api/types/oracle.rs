use serde::{Deserialize, Serialize};
use serde_with::{base64::Base64, serde_as, DisplayFromStr};
use solana_pubkey::Pubkey;

use super::network::Network;

#[serde_as]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateOracleQuoteRequest {
    pub network: Network,
    #[serde_as(as = "DisplayFromStr")]
    pub swig_config_address: Pubkey,
    #[serde_as(as = "Vec<DisplayFromStr>")]
    pub writable_accounts: Vec<Pubkey>,
}

#[serde_as]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateOracleQuoteResponse {
    #[serde_as(as = "DisplayFromStr")]
    pub program_id: Pubkey,
    #[serde_as(as = "Base64")]
    pub instruction_data: Vec<u8>,
    // Proto3 JSON leaves an empty repeated field out.
    #[serde(default)]
    #[serde_as(as = "Vec<DisplayFromStr>")]
    pub omitted_mints: Vec<Pubkey>,
}
