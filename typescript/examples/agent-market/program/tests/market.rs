use borsh::BorshDeserialize;
use litesvm::LiteSVM;
use solana_account::Account;
use solana_address::Address as Pubkey;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_program::{program_option::COption, program_pack::Pack};
use solana_signer::Signer;
use solana_transaction::Transaction;
use swig_practice_market::{instructions::MarketInstruction, market::move_prices, state::*};

struct Desk {
    svm: LiteSVM,
    payer: Keypair,
    wallet: Keypair,
    program: Pubkey,
    market: Pubkey,
    mint: Pubkey,
    portfolio: Pubkey,
    cash: Pubkey,
}

impl Desk {
    fn new() -> Result<Self, Box<dyn std::error::Error>> {
        let mut svm = LiteSVM::new();
        let program = Pubkey::new_unique();
        svm.add_program_from_file(program, "target/deploy/swig_practice_market.so")?;
        let payer = Keypair::new();
        let wallet = Keypair::new();
        svm.airdrop(&payer.pubkey(), 10_000_000_000)
            .map_err(|e| format!("{e:?}"))?;
        let market = Pubkey::find_program_address(&[b"market"], &program).0;
        let mint = Pubkey::find_program_address(&[b"cash"], &program).0;
        let portfolio =
            Pubkey::find_program_address(&[b"portfolio", wallet.pubkey().as_ref()], &program).0;
        let cash = Pubkey::new_unique();
        // A prefunded, system-owned PDA must still be usable.
        svm.set_account(
            market,
            Account {
                lamports: 1,
                data: vec![],
                owner: Pubkey::new_from_array(solana_system_interface::program::ID.to_bytes()),
                executable: false,
                rent_epoch: 0,
            },
        )?;
        let mut desk = Self {
            svm,
            payer,
            wallet,
            program,
            market,
            mint,
            portfolio,
            cash,
        };
        let init = Instruction {
            program_id: program,
            data: borsh::to_vec(&MarketInstruction::Initialize)?,
            accounts: vec![
                AccountMeta::new(desk.payer.pubkey(), true),
                AccountMeta::new(market, false),
                AccountMeta::new(mint, false),
                AccountMeta::new_readonly(Pubkey::new_from_array(spl_token::ID.to_bytes()), false),
                AccountMeta::new_readonly(
                    Pubkey::new_from_array(solana_system_interface::program::ID.to_bytes()),
                    false,
                ),
            ],
        };
        desk.send(init)?;
        let mut data = vec![0; spl_token::state::Account::LEN];
        spl_token::state::Account::pack(
            spl_token::state::Account {
                mint: solana_program::pubkey::Pubkey::new_from_array(mint.to_bytes()),
                owner: solana_program::pubkey::Pubkey::new_from_array(
                    desk.wallet.pubkey().to_bytes(),
                ),
                amount: 0,
                delegate: COption::None,
                state: spl_token::state::AccountState::Initialized,
                is_native: COption::None,
                delegated_amount: 0,
                close_authority: COption::None,
            },
            &mut data,
        )?;
        desk.svm.set_account(
            cash,
            Account {
                lamports: 2_039_280,
                data,
                owner: Pubkey::new_from_array(spl_token::ID.to_bytes()),
                executable: false,
                rent_epoch: 0,
            },
        )?;
        desk.send(desk.join()?)?;
        Ok(desk)
    }

    fn send(&mut self, instruction: Instruction) -> Result<(), Box<dyn std::error::Error>> {
        let needs_wallet = instruction
            .accounts
            .iter()
            .any(|meta| meta.pubkey == self.wallet.pubkey() && meta.is_signer);
        let mut tx = Transaction::new_with_payer(&[instruction], Some(&self.payer.pubkey()));
        if needs_wallet {
            tx.try_sign(&[&self.payer, &self.wallet], self.svm.latest_blockhash())?;
        } else {
            tx.try_sign(&[&self.payer], self.svm.latest_blockhash())?;
        }
        self.svm
            .send_transaction(tx)
            .map_err(|e| format!("{e:?}"))?;
        self.svm.expire_blockhash();
        Ok(())
    }

    fn join(&self) -> Result<Instruction, std::io::Error> {
        Ok(Instruction {
            program_id: self.program,
            data: borsh::to_vec(&MarketInstruction::Join)?,
            accounts: vec![
                AccountMeta::new(self.payer.pubkey(), true),
                AccountMeta::new_readonly(self.wallet.pubkey(), true),
                AccountMeta::new(self.portfolio, false),
                AccountMeta::new_readonly(self.market, false),
                AccountMeta::new(self.mint, false),
                AccountMeta::new(self.cash, false),
                AccountMeta::new_readonly(Pubkey::new_from_array(spl_token::ID.to_bytes()), false),
                AccountMeta::new_readonly(
                    Pubkey::new_from_array(solana_system_interface::program::ID.to_bytes()),
                    false,
                ),
            ],
        })
    }

    fn trade(
        &self,
        buy: bool,
        quantity: u64,
        limit: u64,
        nonce: u64,
    ) -> Result<Instruction, std::io::Error> {
        Ok(Instruction {
            program_id: self.program,
            data: borsh::to_vec(&MarketInstruction::Trade {
                asset: 0,
                buy,
                quantity,
                limit,
                nonce,
            })?,
            accounts: vec![
                AccountMeta::new_readonly(self.wallet.pubkey(), true),
                AccountMeta::new(self.portfolio, false),
                AccountMeta::new(self.market, false),
                AccountMeta::new(self.mint, false),
                AccountMeta::new(self.cash, false),
                AccountMeta::new_readonly(Pubkey::new_from_array(spl_token::ID.to_bytes()), false),
            ],
        })
    }

    fn balance(&self) -> Result<u64, Box<dyn std::error::Error>> {
        let account = self.svm.get_account(&self.cash).ok_or("cash missing")?;
        Ok(spl_token::state::Account::unpack(&account.data)?.amount)
    }
}

#[test]
fn buys_burn_cash_sells_mint_cash_and_ripple_all_prices() -> Result<(), Box<dyn std::error::Error>>
{
    let mut desk = Desk::new()?;
    assert_eq!(desk.balance()?, STARTING_CASH);
    desk.send(desk.trade(true, 2, 20_000_000, 1)?)?;
    assert_eq!(desk.balance()?, STARTING_CASH - 20_000_000);
    let board = Market::try_from_slice(
        &desk
            .svm
            .get_account(&desk.market)
            .ok_or("market missing")?
            .data,
    )?;
    assert_eq!(board.trades, 1);
    assert!(board.prices[0] > INITIAL_PRICE);
    assert!(board
        .prices
        .iter()
        .skip(1)
        .any(|price| *price != INITIAL_PRICE));
    let position = Portfolio::try_from_slice(
        &desk
            .svm
            .get_account(&desk.portfolio)
            .ok_or("position missing")?
            .data,
    )?;
    assert_eq!(position.shares[0], 2);
    desk.send(desk.trade(false, 2, 0, 2)?)?;
    assert_eq!(
        desk.balance()?,
        STARTING_CASH - 20_000_000 + 2 * board.prices[0]
    );
    Ok(())
}

#[test]
fn rejected_orders_leave_market_portfolio_and_cash_unchanged(
) -> Result<(), Box<dyn std::error::Error>> {
    let mut desk = Desk::new()?;
    let before =
        [desk.market, desk.portfolio, desk.cash, desk.mint].map(|key| desk.svm.get_account(&key));
    for (buy, quantity, limit, nonce, error) in [
        (true, 1, 1, 1, "Custom(7004)"),
        (false, 1, 0, 1, "Custom(7005)"),
        (true, 1, u64::MAX, 2, "Custom(7006)"),
        (true, 0, u64::MAX, 1, "Custom(7002)"),
    ] {
        let rejected = desk.send(desk.trade(buy, quantity, limit, nonce)?);
        assert!(rejected.is_err());
        assert!(rejected
            .err()
            .ok_or("missing rejection")?
            .to_string()
            .contains(error));
        assert_eq!(
            before,
            [desk.market, desk.portfolio, desk.cash, desk.mint]
                .map(|key| desk.svm.get_account(&key))
        );
    }
    let mut foreign = desk.trade(true, 1, u64::MAX, 1)?;
    foreign.accounts[1].pubkey = desk.market;
    assert!(desk.send(foreign).is_err());
    assert_eq!(
        before,
        [desk.market, desk.portfolio, desk.cash, desk.mint].map(|key| desk.svm.get_account(&key))
    );
    // Join is a one-time credit, not an infinite refill.
    assert!(desk.send(desk.join()?).is_err());
    assert_eq!(desk.balance()?, STARTING_CASH);
    Ok(())
}

#[test]
fn wire_layout_and_price_bounds_are_stable() -> Result<(), Box<dyn std::error::Error>> {
    let mut market = Market::new();
    assert_eq!(borsh::to_vec(&market)?.len(), Market::LEN);
    assert_eq!(Market::LEN, 1064);
    assert_eq!(
        borsh::to_vec(&MarketInstruction::Trade {
            asset: 9,
            buy: true,
            quantity: 2,
            limit: 20_000_000,
            nonce: 3
        })?,
        vec![2, 9, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 45, 49, 1, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0]
    );
    market.prices = [MAX_PRICE; ASSET_COUNT];
    for i in 0..20_000 {
        market.trades = i;
        move_prices(&mut market, 0, i % 2 == 0, i)?;
        assert!(market
            .prices
            .iter()
            .all(|price| *price >= MIN_PRICE && *price <= MAX_PRICE));
    }
    assert!(MarketInstruction::try_from_slice(&[1, 0]).is_err());
    let mut bytes = borsh::to_vec(&market)?;
    bytes.push(0);
    assert!(Market::try_from_slice(&bytes).is_err());
    Ok(())
}

#[test]
fn signer_and_foreign_wallet_accounts_cannot_authorize_a_trade(
) -> Result<(), Box<dyn std::error::Error>> {
    let mut desk = Desk::new()?;
    // Enroll a second real wallet through the same program in the same SVM.
    let original_wallet = std::mem::replace(&mut desk.wallet, Keypair::new());
    let original_portfolio = desk.portfolio;
    let original_cash = desk.cash;
    desk.portfolio = Pubkey::find_program_address(
        &[b"portfolio", desk.wallet.pubkey().as_ref()],
        &desk.program,
    )
    .0;
    desk.cash = Pubkey::new_unique();
    let mut cash_account = desk.svm.get_account(&original_cash).ok_or("cash missing")?;
    let mut token = spl_token::state::Account::unpack(&cash_account.data)?;
    token.owner = solana_program::pubkey::Pubkey::new_from_array(desk.wallet.pubkey().to_bytes());
    token.amount = 0;
    spl_token::state::Account::pack(token, &mut cash_account.data)?;
    desk.svm.set_account(desk.cash, cash_account)?;
    desk.send(desk.join()?)?;
    let foreign_portfolio = desk.portfolio;
    let foreign_cash = desk.cash;
    desk.wallet = original_wallet;
    desk.portfolio = original_portfolio;
    desk.cash = original_cash;
    let watched = [
        desk.market,
        desk.portfolio,
        desk.cash,
        desk.mint,
        foreign_portfolio,
        foreign_cash,
    ];
    let before = watched.map(|key| desk.svm.get_account(&key));
    for target in 0..4 {
        let mut instruction = desk.trade(true, 1, u64::MAX, 1)?;
        match target {
            0 => instruction.accounts[0].is_signer = false,
            1 => instruction.accounts[1].pubkey = foreign_portfolio,
            2 => instruction.accounts[4].pubkey = foreign_cash,
            _ => {
                instruction.accounts[5].pubkey =
                    Pubkey::new_from_array(solana_system_interface::program::ID.to_bytes())
            }
        }
        let error = desk.send(instruction).err().ok_or("expected rejection")?;
        assert!(error.to_string().contains("Custom(7000)"));
        assert_eq!(before, watched.map(|key| desk.svm.get_account(&key)));
    }
    Ok(())
}

#[test]
fn token_program_rejection_rolls_back_the_entire_trade() -> Result<(), Box<dyn std::error::Error>> {
    let mut desk = Desk::new()?;
    let watched = [desk.market, desk.portfolio, desk.cash, desk.mint];
    let before = watched.map(|key| desk.svm.get_account(&key));
    let error = desk
        .send(desk.trade(true, 101, u64::MAX, 1)?)
        .err()
        .ok_or("expected rejection")?
        .to_string();
    assert!(
        error.contains(
            "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x1"
        ),
        "{error}"
    );
    assert!(error.contains("Error: insufficient funds"), "{error}");
    assert!(error.contains("Custom(1)"));
    assert_eq!(before, watched.map(|key| desk.svm.get_account(&key)));
    desk.send(desk.trade(true, 1, u64::MAX, 1)?)?;
    let position = Portfolio::try_from_slice(
        &desk
            .svm
            .get_account(&desk.portfolio)
            .ok_or("position missing")?
            .data,
    )?;
    assert_eq!(position.trades, 1);
    assert_eq!(position.shares[0], 1);
    Ok(())
}

#[test]
fn wrong_mint_cash_is_rejected_before_token_cpi() -> Result<(), Box<dyn std::error::Error>> {
    let mut desk = Desk::new()?;
    let other_mint = Pubkey::new_unique();
    let mint = desk.svm.get_account(&desk.mint).ok_or("mint missing")?;
    desk.svm.set_account(other_mint, mint)?;
    let mut account = desk.svm.get_account(&desk.cash).ok_or("cash missing")?;
    let mut token = spl_token::state::Account::unpack(&account.data)?;
    token.mint = solana_program::pubkey::Pubkey::new_from_array(other_mint.to_bytes());
    spl_token::state::Account::pack(token, &mut account.data)?;
    desk.svm.set_account(desk.cash, account)?;
    let watched = [
        desk.market,
        desk.portfolio,
        desk.cash,
        desk.mint,
        other_mint,
    ];
    let before = watched.map(|key| desk.svm.get_account(&key));
    let error = desk
        .send(desk.trade(true, 1, u64::MAX, 1)?)
        .err()
        .ok_or("expected rejection")?
        .to_string();
    assert!(error.contains("Custom(7000)"));
    assert!(!error.contains("Instruction: BurnChecked"));
    assert_eq!(before, watched.map(|key| desk.svm.get_account(&key)));
    Ok(())
}
