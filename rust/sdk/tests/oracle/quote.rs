use std::error::Error;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use solana_pubkey::Pubkey;

use super::{OracleChargeError, OracleQuote, OracleQuotePrice};
use crate::{
    api::types::oracle::CreateOracleQuoteResponse,
    hosted_support::{config, queue, response},
    oracle_test_support::{
        quote_args, reference_instruction_data, reference_quote, reference_response,
    },
    GetOracleQuoteError, WalletClient,
};

const WSOL: Pubkey = Pubkey::from_str_const("So11111111111111111111111111111111111111112");
const USDC: Pubkey = Pubkey::from_str_const("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const BONK: Pubkey = Pubkey::from_str_const("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263");
const LAYOUT: &str = "the instruction does not have the single-signature layout";
const MALFORMED: &str = "malformed quote response";

fn with_field(field: &str, value: Value) -> Result<Value, Box<dyn Error>> {
    let mut response = reference_response()?;
    response[field] = value;
    Ok(response)
}

fn with_data(mutate: fn(&mut Vec<u8>)) -> Result<Value, Box<dyn Error>> {
    let mut data = reference_instruction_data()?;
    mutate(&mut data);
    with_field("instructionData", json!(STANDARD.encode(data)))
}

#[test]
fn parses_the_reference_quote() -> Result<(), Box<dyn Error>> {
    let quote = reference_quote()?;

    assert_eq!(
        quote.signer,
        Pubkey::from_str_const("GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB")
    );
    assert_eq!(quote.slot, 400_000_000);
    assert_eq!(quote.expires_after_slot, 400_000_016);
    assert_eq!(
        quote.prices,
        vec![
            OracleQuotePrice {
                mint: WSOL,
                usd_rate: 40_757_576_640_696,
                usd_shift: 49
            },
            OracleQuotePrice {
                mint: USDC,
                usd_rate: 549_645_862_857,
                usd_shift: 39
            },
            OracleQuotePrice {
                mint: BONK,
                usd_rate: 8_479_984,
                usd_shift: 36
            },
        ]
    );
    assert!(quote.omitted_mints.is_empty());
    assert_eq!(quote.instruction_data, reference_instruction_data()?);
    Ok(())
}

#[test]
fn keeps_omitted_mints_and_reads_an_absent_list_as_empty() -> Result<(), Box<dyn Error>> {
    let unpriced = Pubkey::new_from_array([9; 32]);
    let response: CreateOracleQuoteResponse =
        serde_json::from_value(with_field("omittedMints", json!([unpriced.to_string()]))?)?;
    assert_eq!(
        OracleQuote::try_from(response)?.omitted_mints,
        vec![unpriced]
    );

    let mut absent = reference_response()?;
    absent
        .as_object_mut()
        .ok_or("response object")?
        .remove("omittedMints");
    let response: CreateOracleQuoteResponse = serde_json::from_value(absent)?;
    assert!(OracleQuote::try_from(response)?.omitted_mints.is_empty());
    Ok(())
}

#[test]
fn charges_what_the_program_charges_rounded_up() -> Result<(), Box<dyn Error>> {
    let quote = reference_quote()?;

    assert_eq!(quote.charge(&WSOL, 1_000_000_000), Ok(72_400_001));
    assert_eq!(quote.charge(&USDC, 1_000_000), Ok(999_801));
    assert_eq!(quote.charge(&BONK, 100_000_000_000), Ok(12_340_001));
    assert_eq!(quote.charge(&WSOL, 0), Ok(0));
    assert_eq!(
        quote.charge(&Pubkey::new_from_array([9; 32]), 1),
        Err(OracleChargeError::MintNotQuoted)
    );
    let priced = |usd_rate, usd_shift| OracleQuote {
        prices: vec![OracleQuotePrice {
            mint: WSOL,
            usd_rate,
            usd_shift,
        }],
        ..quote.clone()
    };
    assert_eq!(priced(2, 1).charge(&WSOL, u64::MAX), Ok(u64::MAX));
    assert_eq!(
        priced(1 << 62, 1).charge(&WSOL, u64::MAX),
        Err(OracleChargeError::ValueTooLarge)
    );
    assert_eq!(priced(1, 200).charge(&WSOL, 1), Ok(1));
    Ok(())
}

#[test]
fn a_quote_is_fresh_from_its_slot_through_16_slots_later() -> Result<(), Box<dyn Error>> {
    let quote = reference_quote()?;

    assert!(quote.is_fresh(400_000_000));
    assert!(quote.is_fresh(400_000_016));
    assert!(!quote.is_fresh(400_000_017));
    assert!(!quote.is_fresh(399_999_999));
    Ok(())
}

#[tokio::test]
async fn refuses_anything_but_the_single_signature_quote_layout() -> Result<(), Box<dyn Error>> {
    const FIRST_MINT: usize = 112 + 17;
    let fixture = reference_response()?;
    let mut without_data = fixture.clone();
    without_data
        .as_object_mut()
        .ok_or("response object")?
        .remove("instructionData");
    let cases = [
        (Value::Null, MALFORMED),
        (
            json!([
                fixture["programId"],
                fixture["instructionData"],
                fixture["omittedMints"]
            ]),
            MALFORMED,
        ),
        (
            with_field("programId", json!(WSOL.to_string()))?,
            "the instruction is not for the ed25519 program",
        ),
        (with_field("instructionData", json!("!!!"))?, MALFORMED),
        (without_data, MALFORMED),
        (with_data(|data| data[0] = 2)?, LAYOUT),
        (with_data(|data| data[2] = 49)?, LAYOUT),
        (with_data(|data| data[4] = 0)?, LAYOUT),
        (with_data(|data| data[12] ^= 1)?, LAYOUT),
        (
            with_data(|data| {
                data.truncate(112 + 16);
                data[12] = 16;
                data[13] = 0;
            })?,
            LAYOUT,
        ),
        (
            with_data(|data| data[112] ^= 1)?,
            "the message is not a Swig quote",
        ),
        (
            with_data(|data| data[128] = 0)?,
            "the quote must price 1 to 10 mints",
        ),
        (
            with_data(|data| data[128] = 11)?,
            "the quote must price 1 to 10 mints",
        ),
        (
            with_data(|data| {
                data.pop();
                data[12] -= 1;
            })?,
            "the message length does not match its entries",
        ),
        (
            with_data(|data| data[FIRST_MINT + 40] = 0)?,
            "a price shift is out of range",
        ),
        (
            with_data(|data| data[FIRST_MINT + 40] = 64)?,
            "a price shift is out of range",
        ),
        (
            with_data(|data| data.copy_within(FIRST_MINT..FIRST_MINT + 32, FIRST_MINT + 41))?,
            "a mint is priced twice",
        ),
        (with_field("omittedMints", json!(["not-a-key"]))?, MALFORMED),
        (
            with_field("omittedMints", json!([WSOL.to_string()]))?,
            "omittedMints must be public keys the quote does not price",
        ),
        (with_field("omittedMints", json!("nope"))?, MALFORMED),
        (with_field("omittedMints", Value::Null)?, MALFORMED),
    ];
    for (body, reason) in cases {
        let client = WalletClient::new(config())?;
        queue(&client.http, vec![Ok(response(200, body.clone()))])?;
        let result = client.get_oracle_quote(quote_args()).await;
        assert!(
            matches!(result, Err(GetOracleQuoteError::InvalidResponse(actual)) if actual == reason),
            "{body}"
        );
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
    }
    Ok(())
}
