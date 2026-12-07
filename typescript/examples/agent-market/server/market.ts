import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';

export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const STARTING_CASH = 1_000_000_000n;
export const AGENT_BUDGET = 250_000_000n;
export const WINDOW = 216_000n;
export const MARKET_SIZE = 1064;

export function marketAddresses(program: PublicKey, wallet?: PublicKey) {
  const market = PublicKey.findProgramAddressSync(
    [Buffer.from('market')],
    program,
  )[0];
  const mint = PublicKey.findProgramAddressSync(
    [Buffer.from('cash')],
    program,
  )[0];
  return {
    market,
    mint,
    ...(wallet
      ? {
          portfolio: PublicKey.findProgramAddressSync(
            [Buffer.from('portfolio'), wallet.toBuffer()],
            program,
          )[0],
          cash: getAssociatedTokenAddressSync(mint, wallet, true),
        }
      : {}),
  };
}

export function decodeMarket(data: Buffer) {
  if (
    data.length !== MARKET_SIZE ||
    data.subarray(0, 8).toString() !== 'SWIGMKT1'
  )
    throw new Error('Unsupported practice market account.');
  const prices = Array.from({ length: 10 }, (_, i) =>
    data.readBigUInt64LE(16 + i * 8),
  );
  if (prices.some((price) => price < 1_000_000n || price > 100_000_000n))
    throw new Error('Invalid market prices.');
  const previous = Array.from({ length: 10 }, (_, i) =>
    data.readBigUInt64LE(96 + i * 8),
  );
  const trades = data.readBigUInt64LE(8);
  const history = Array.from({ length: 12 }, (_, i) => {
    const at = 176 + i * 74;
    return {
      wallet: new PublicKey(data.subarray(at, at + 32)).toBase58(),
      sequence: data.readBigUInt64LE(at + 32).toString(),
      slot: data.readBigUInt64LE(at + 40).toString(),
      asset: data.readUInt8(at + 48),
      buy: data.readUInt8(at + 49) === 1,
      quantity: data.readBigUInt64LE(at + 50).toString(),
      price: data.readBigUInt64LE(at + 58).toString(),
      index: data.readBigUInt64LE(at + 66).toString(),
    };
  })
    .filter((trade) => trade.sequence !== '0')
    .sort((a, b) => (BigInt(a.sequence) < BigInt(b.sequence) ? -1 : 1));
  if (
    history.some(
      (trade) => trade.asset >= 10 || BigInt(trade.sequence) > trades,
    )
  )
    throw new Error('Invalid market history.');
  return { prices, previous, trades, history };
}

export function decodePortfolio(data: Buffer, wallet: PublicKey) {
  if (
    data.length !== 128 ||
    data.subarray(0, 8).toString() !== 'SWIGPOS1' ||
    !data.subarray(8, 40).equals(wallet.toBuffer())
  )
    throw new Error('Unsupported portfolio account.');
  return {
    trades: data.readBigUInt64LE(40),
    shares: Array.from({ length: 10 }, (_, i) =>
      data.readBigUInt64LE(48 + i * 8),
    ),
  };
}

export function initializeInstruction(program: PublicKey, payer: PublicKey) {
  const { market, mint } = marketAddresses(program);
  return new TransactionInstruction({
    programId: program,
    data: Buffer.from([0]),
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
}

export function joinInstruction(
  program: PublicKey,
  payer: PublicKey,
  wallet: PublicKey,
) {
  const { market, mint, portfolio, cash } = marketAddresses(program, wallet);
  if (!portfolio || !cash) throw new Error('Missing wallet addresses.');
  return new TransactionInstruction({
    programId: program,
    data: Buffer.from([1]),
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: wallet, isSigner: true, isWritable: false },
      { pubkey: portfolio, isSigner: false, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: cash, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
}

export function tradeInstruction(
  program: PublicKey,
  wallet: PublicKey,
  order: {
    asset: number;
    buy: boolean;
    quantity: bigint;
    limit: bigint;
    nonce: bigint;
  },
) {
  if (
    !Number.isInteger(order.asset) ||
    order.asset < 0 ||
    order.asset > 9 ||
    order.quantity < 1n ||
    order.quantity > 1000n
  )
    throw new Error('Invalid order.');
  const { market, mint, portfolio, cash } = marketAddresses(program, wallet);
  if (!portfolio || !cash) throw new Error('Missing wallet addresses.');
  const data = Buffer.alloc(27);
  data[0] = 2;
  data[1] = order.asset;
  data[2] = Number(order.buy);
  data.writeBigUInt64LE(order.quantity, 3);
  data.writeBigUInt64LE(order.limit, 11);
  data.writeBigUInt64LE(order.nonce, 19);
  return new TransactionInstruction({
    programId: program,
    data,
    keys: [
      { pubkey: wallet, isSigner: true, isWritable: false },
      { pubkey: portfolio, isSigner: false, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: cash, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
  });
}
