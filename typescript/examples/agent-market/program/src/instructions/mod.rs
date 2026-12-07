mod initialize;
mod join;
mod trade;

use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::{
    account_info::AccountInfo, entrypoint::ProgramResult, program_error::ProgramError,
    pubkey::Pubkey,
};

#[derive(BorshSerialize, BorshDeserialize, Debug)]
pub enum MarketInstruction {
    Initialize,
    Join,
    Trade {
        asset: u8,
        buy: bool,
        quantity: u64,
        limit: u64,
        nonce: u64,
    },
}

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let instruction = MarketInstruction::try_from_slice(data)
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    match instruction {
        MarketInstruction::Initialize => initialize::process(program_id, accounts),
        MarketInstruction::Join => join::process(program_id, accounts),
        MarketInstruction::Trade {
            asset,
            buy,
            quantity,
            limit,
            nonce,
        } => trade::process(program_id, accounts, asset, buy, quantity, limit, nonce),
    }
}
