use solana_program::program_error::ProgramError;

#[derive(Debug, thiserror::Error)]
#[repr(u32)]
pub enum MarketError {
    #[error("Wrong account, program, or PDA")]
    InvalidAccount = 7000,
    #[error("Unsupported account layout")]
    InvalidState,
    #[error("Invalid asset or quantity")]
    InvalidTrade,
    #[error("Arithmetic overflow")]
    Overflow,
    #[error("Price moved beyond the approved limit")]
    Slippage,
    #[error("Not enough shares")]
    InsufficientShares,
    #[error("Trade nonce is stale")]
    StaleNonce,
}

impl From<MarketError> for ProgramError {
    fn from(error: MarketError) -> Self {
        Self::Custom(error as u32)
    }
}
