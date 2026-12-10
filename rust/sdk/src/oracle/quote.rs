use std::collections::BTreeSet;

use solana_pubkey::Pubkey;

use crate::api::{error::ApiConversionError, types::oracle::CreateOracleQuoteResponse};

pub(super) const ED25519_PROGRAM: Pubkey =
    Pubkey::from_str_const("Ed25519SigVerify111111111111111111111111111");
pub(super) const QUOTE_DOMAIN: &[u8; 8] = b"SWIGQT01";
pub(super) const MESSAGE_AT: usize = 112;
const MAX_AGE_SLOTS: u64 = 16;
const ENTRY_LEN: usize = 41;
const MAX_ENTRIES: u8 = 10;
const LAYOUT: &str = "the instruction does not have the single-signature layout";
const ENTRIES: &str = "the message length does not match its entries";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct OracleQuotePrice {
    pub mint: Pubkey,
    pub usd_rate: u64,
    pub usd_shift: u8,
}

/// A signed USD price quote for the SignV2 of a role with an oracle limit.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleQuote {
    /// The ed25519 instruction data to place before SignV2, unmodified.
    pub instruction_data: Vec<u8>,
    pub signer: Pubkey,
    pub slot: u64,
    /// The last slot at which the program still accepts the quote.
    pub expires_after_slot: u64,
    pub prices: Vec<OracleQuotePrice>,
    /// Mints in the request the service did not price; spending them fails on chain.
    pub omitted_mints: Vec<Pubkey>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub enum OracleChargeError {
    #[error("the quote does not price this mint; spending it would fail on chain")]
    MintNotQuoted,
    #[error("the spend is worth more micro-USD than fits in 64 bits")]
    ValueTooLarge,
}

impl OracleQuote {
    /// The micro-USD the program charges for spending `amount` base units of `mint`.
    pub fn charge(&self, mint: &Pubkey, amount: u64) -> Result<u64, OracleChargeError> {
        let price = self
            .prices
            .iter()
            .find(|price| price.mint == *mint)
            .ok_or(OracleChargeError::MintNotQuoted)?;
        let value = u128::from(amount) * u128::from(price.usd_rate);
        let charge = match 1u128.checked_shl(u32::from(price.usd_shift)) {
            Some(divisor) => value.div_ceil(divisor),
            // Dividing a u128 by 2^128 or more rounds any nonzero value up to one.
            None => u128::from(value > 0),
        };
        u64::try_from(charge).map_err(|_| OracleChargeError::ValueTooLarge)
    }

    /// Whether the program accepts the quote in a transaction landing at `slot`.
    pub fn is_fresh(&self, slot: u64) -> bool {
        self.slot <= slot && slot <= self.expires_after_slot
    }
}

impl TryFrom<CreateOracleQuoteResponse> for OracleQuote {
    type Error = ApiConversionError;

    fn try_from(response: CreateOracleQuoteResponse) -> Result<Self, Self::Error> {
        if response.program_id != ED25519_PROGRAM {
            return Err(ApiConversionError::Invalid(
                "the instruction is not for the ed25519 program",
            ));
        }
        let (signer, message) = signed_message(&response.instruction_data)?;
        let (slot, entries) = quote_entries(message)?;
        let prices = entries
            .chunks_exact(ENTRY_LEN)
            .map(quote_price)
            .collect::<Result<Vec<_>, _>>()?;
        let mints: BTreeSet<Pubkey> = prices.iter().map(|price| price.mint).collect();
        if mints.len() != prices.len() {
            return Err(ApiConversionError::Invalid("a mint is priced twice"));
        }
        if response
            .omitted_mints
            .iter()
            .any(|mint| mints.contains(mint))
        {
            return Err(ApiConversionError::Invalid(
                "omittedMints must be public keys the quote does not price",
            ));
        }
        Ok(Self {
            instruction_data: response.instruction_data,
            signer,
            slot,
            expires_after_slot: slot.saturating_add(MAX_AGE_SLOTS),
            prices,
            omitted_mints: response.omitted_mints,
        })
    }
}

/// One signature whose parts all sit in this instruction: the only bytes the runtime verified.
fn signed_message(data: &[u8]) -> Result<(Pubkey, &[u8]), ApiConversionError> {
    let (header, rest) = data
        .split_first_chunk::<16>()
        .ok_or(ApiConversionError::Invalid(LAYOUT))?;
    let (signer, rest) = rest
        .split_first_chunk::<32>()
        .ok_or(ApiConversionError::Invalid(LAYOUT))?;
    let (_signature, message) = rest
        .split_first_chunk::<64>()
        .ok_or(ApiConversionError::Invalid(LAYOUT))?;
    let [size_low, size_high] = u16::try_from(message.len())
        .map_err(|_| ApiConversionError::Invalid(LAYOUT))?
        .to_le_bytes();
    let layout = [
        1, 0, 48, 0, 0xFF, 0xFF, 16, 0, 0xFF, 0xFF, 112, 0, size_low, size_high, 0xFF, 0xFF,
    ];
    if *header != layout {
        return Err(ApiConversionError::Invalid(LAYOUT));
    }
    Ok((Pubkey::new_from_array(*signer), message))
}

fn quote_entries(message: &[u8]) -> Result<(u64, &[u8]), ApiConversionError> {
    let (domain, rest) = message
        .split_first_chunk::<8>()
        .ok_or(ApiConversionError::Invalid(LAYOUT))?;
    let (slot, rest) = rest
        .split_first_chunk::<8>()
        .ok_or(ApiConversionError::Invalid(LAYOUT))?;
    let (count, entries) = rest
        .split_first()
        .ok_or(ApiConversionError::Invalid(LAYOUT))?;
    if domain != QUOTE_DOMAIN {
        return Err(ApiConversionError::Invalid(
            "the message is not a Swig quote",
        ));
    }
    if !(1..=MAX_ENTRIES).contains(count) {
        return Err(ApiConversionError::Invalid(
            "the quote must price 1 to 10 mints",
        ));
    }
    if entries.len() != ENTRY_LEN * usize::from(*count) {
        return Err(ApiConversionError::Invalid(ENTRIES));
    }
    Ok((u64::from_le_bytes(*slot), entries))
}

fn quote_price(entry: &[u8]) -> Result<OracleQuotePrice, ApiConversionError> {
    let (mint, rest) = entry
        .split_first_chunk::<32>()
        .ok_or(ApiConversionError::Invalid(ENTRIES))?;
    let (usd_rate, rest) = rest
        .split_first_chunk::<8>()
        .ok_or(ApiConversionError::Invalid(ENTRIES))?;
    let &[usd_shift] = rest else {
        return Err(ApiConversionError::Invalid(ENTRIES));
    };
    if !(1..=63).contains(&usd_shift) {
        return Err(ApiConversionError::Invalid("a price shift is out of range"));
    }
    Ok(OracleQuotePrice {
        mint: Pubkey::new_from_array(*mint),
        usd_rate: u64::from_le_bytes(*usd_rate),
        usd_shift,
    })
}

#[cfg(test)]
#[path = "../../tests/oracle/quote.rs"]
mod tests;
