use borsh::{BorshDeserialize, BorshSerialize};

pub const ASSET_COUNT: usize = 10;
pub const HISTORY: usize = 12;
pub const INITIAL_PRICE: u64 = 10_000_000;
pub const STARTING_CASH: u64 = 1_000_000_000;
pub const MIN_PRICE: u64 = 1_000_000;
pub const MAX_PRICE: u64 = 100_000_000;
pub const MARKET_TAG: [u8; 8] = *b"SWIGMKT1";
pub const PORTFOLIO_TAG: [u8; 8] = *b"SWIGPOS1";

#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Default, Debug, PartialEq)]
pub struct Trade {
    pub wallet: [u8; 32],
    pub sequence: u64,
    pub slot: u64,
    pub asset: u8,
    pub buy: bool,
    pub quantity: u64,
    pub price: u64,
    pub index: u64,
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq)]
pub struct Market {
    pub tag: [u8; 8],
    pub trades: u64,
    pub prices: [u64; ASSET_COUNT],
    pub previous: [u64; ASSET_COUNT],
    pub history: [Trade; HISTORY],
}

impl Market {
    pub const LEN: usize = 8 + 8 + 80 + 80 + HISTORY * 74;

    pub fn new() -> Self {
        Self {
            tag: MARKET_TAG,
            trades: 0,
            prices: [INITIAL_PRICE; ASSET_COUNT],
            previous: [INITIAL_PRICE; ASSET_COUNT],
            history: [Trade::default(); HISTORY],
        }
    }
}

impl Default for Market {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq)]
pub struct Portfolio {
    pub tag: [u8; 8],
    pub wallet: [u8; 32],
    pub trades: u64,
    pub shares: [u64; ASSET_COUNT],
}

impl Portfolio {
    pub const LEN: usize = 8 + 32 + 8 + 80;
}
