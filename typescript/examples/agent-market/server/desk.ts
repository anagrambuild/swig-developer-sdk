import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  createAssociatedTokenAccountIdempotentInstruction,
  unpackAccount,
} from '@solana/spl-token';
import {
  fetchSwig,
  Swig,
  SWIG_PROGRAM_ADDRESS_STRING,
  getRemoveAuthorityInstructions,
  getSignInstructions,
  getSwigWalletAddress,
  type Actions,
} from '@swig-wallet/classic';
import { SwigClient } from '@swig-wallet/developer-sdk';
import { randomInt, randomUUID } from 'node:crypto';
import { agents } from '../src/assets';
import {
  ACTION_HEADER_LENGTH,
  Permission,
  getActionHeaderDecoder,
  getTokenRecurringLimitDecoder,
  type TokenRecurringLimit,
} from '@swig-wallet/coder';
import {
  AGENT_BUDGET,
  DEVNET_GENESIS,
  WINDOW,
  decodeMarket,
  decodePortfolio,
  joinInstruction,
  marketAddresses,
  tradeInstruction,
} from './market';
import { type Command, ownerCommands, saveCommand } from './commands';
import { DemoState } from './state';
import { verifyEd25519 } from './security';

export function allowance(
  actions: Actions,
  mint: PublicKey,
  slot: bigint,
): bigint {
  // Decode the actual two grants. In classic 3.0.0 tokenSpend() can select
  // ProgramAll's zero allowance before the token action; its ordering must not
  // turn a valid on-chain grant into an unavailable dashboard.
  const raw = actions.bytes();
  let cursor = 0;
  let programAll = false;
  let spend: TokenRecurringLimit | undefined;
  if (actions.count !== 2)
    throw new Error('The on-chain agent policy has changed.');
  for (let i = 0; i < actions.count; i++) {
    const header = getActionHeaderDecoder().decode(
      raw.slice(cursor, cursor + ACTION_HEADER_LENGTH),
    );
    const start = cursor + ACTION_HEADER_LENGTH;
    if (
      header.boundary < start ||
      header.boundary > raw.length ||
      header.boundary - start !== header.length
    )
      throw new Error('Invalid permission boundary.');
    if (
      header.permission === Permission.ProgramAll &&
      !programAll &&
      header.length === 0
    )
      programAll = true;
    else if (
      header.permission === Permission.TokenRecurringLimit &&
      !spend &&
      header.length === 64
    )
      spend = getTokenRecurringLimitDecoder().decode(
        raw.slice(start, header.boundary),
      );
    else throw new Error('The on-chain agent policy has changed.');
    cursor = header.boundary;
  }
  if (
    !programAll ||
    !spend ||
    cursor !== raw.length ||
    !Buffer.from(spend.mint).equals(mint.toBuffer()) ||
    spend.recurringAmount !== AGENT_BUDGET ||
    spend.window !== WINDOW ||
    spend.currentAmount > AGENT_BUDGET
  )
    throw new Error(
      'The on-chain agent policy has changed. Review it in Pocket Swig before trading.',
    );
  return slot > spend.lastReset + WINDOW ? AGENT_BUDGET : spend.currentAmount;
}

export class TradingDesk {
  readonly busy = new Set<string>();

  constructor(
    readonly client: SwigClient | null,
    readonly rpc: Connection,
    readonly program: PublicKey,
    readonly state: DemoState,
    readonly keys: Keypair[],
  ) {
    state.db.exec(
      'CREATE TABLE IF NOT EXISTS agent_settings (owner TEXT NOT NULL, agent INTEGER NOT NULL, paused INTEGER NOT NULL, PRIMARY KEY(owner, agent))',
    );
  }

  paused(owner: string, agent: number): boolean {
    return (
      this.state.db
        .prepare(
          'SELECT paused FROM agent_settings WHERE owner = ? AND agent = ?',
        )
        .get(owner, agent)?.paused === 1
    );
  }

  pause(owner: string, agent: number, paused: boolean): void {
    this.state.db
      .prepare(
        'INSERT INTO agent_settings VALUES (?, ?, ?) ON CONFLICT(owner, agent) DO UPDATE SET paused = excluded.paused',
      )
      .run(owner, agent, Number(paused));
  }

  async snapshot(owner: string | null) {
    const { market, mint } = marketAddresses(this.program);
    const setups = agents.map((agent) =>
      owner ? this.state.getAttempt(owner, agent.id) : null,
    );
    const addresses = [market];
    const offsets = new Map<number, number>();
    for (const agent of agents) {
      const setup = setups[agent.id];
      if (setup?.step.kind !== 'ready') continue;
      const wallet = new PublicKey(setup.walletAddress);
      const location = marketAddresses(this.program, wallet);
      if (!location.cash || !location.portfolio)
        throw new Error('Missing portfolio addresses.');
      offsets.set(agent.id, addresses.length);
      addresses.push(
        wallet,
        location.cash,
        location.portfolio,
        new PublicKey(setup.swigConfigAddress),
      );
    }
    // One bank snapshot for prices, positions and permissions, including all three agents.
    const batch = await this.rpc.getMultipleAccountsInfoAndContext(
      addresses,
      'confirmed',
    );
    const boardAccount = { context: batch.context, value: batch.value[0] };
    if (!boardAccount.value?.owner.equals(this.program))
      throw new Error('The shared market has not been initialized.');
    const board = decodeMarket(boardAccount.value.data);
    const vaults = [];
    for (const agent of agents) {
      const key = this.keys[agent.id];
      if (!key) throw new Error('Agent keys are missing. Run npm run setup.');
      const setup = setups[agent.id];
      const basic = {
        id: agent.id,
        publicKey: key.publicKey.toBase58(),
        paused: owner ? this.paused(owner, agent.id) : false,
      };
      if (!setup || setup.step.kind !== 'ready') {
        vaults.push({
          ...basic,
          state: 'inactive' as const,
          wallet: setup?.walletAddress ?? null,
          config: setup?.swigConfigAddress ?? null,
          cash: null,
          sol: null,
          shares: null,
          remaining: null,
        });
        continue;
      }
      const wallet = new PublicKey(setup.walletAddress);
      const addresses = marketAddresses(this.program, wallet);
      if (!addresses.portfolio || !addresses.cash)
        throw new Error('Missing portfolio addresses.');
      const offset = offsets.get(agent.id);
      if (offset === undefined) throw new Error('Missing wallet snapshot.');
      const accounts = batch.value.slice(offset, offset + 4);
      const config = accounts[3];
      if (!config?.owner.equals(new PublicKey(SWIG_PROGRAM_ADDRESS_STRING)))
        throw new Error('Invalid Swig configuration.');
      const swig = Swig.fromRawAccountData(
        new PublicKey(setup.swigConfigAddress),
        config.data,
      );
      if (!(await getSwigWalletAddress(swig)).equals(wallet))
        throw new Error('Wallet address mismatch.');
      const matching = swig.findRolesByEd25519SignerPk(key.publicKey);
      const role = matching[0];
      if (matching.length > 1)
        throw new Error(
          'The agent has more than one role. Review its permissions.',
        );
      const cashAccount = accounts[1];
      const portfolioAccount = accounts[2];
      const position = portfolioAccount
        ? decodePortfolio(portfolioAccount.data, wallet)
        : null;
      if (portfolioAccount && !portfolioAccount.owner.equals(this.program))
        throw new Error('Invalid portfolio owner.');
      const balance = cashAccount
        ? unpackAccount(addresses.cash, cashAccount)
        : null;
      if (
        balance &&
        (!balance.owner.equals(wallet) || !balance.mint.equals(mint))
      )
        throw new Error('Invalid cash account.');
      vaults.push({
        ...basic,
        state: !role
          ? ('revoked' as const)
          : position
            ? ('ready' as const)
            : ('unfunded' as const),
        wallet: setup.walletAddress,
        config: setup.swigConfigAddress,
        cash: (balance?.amount ?? 0n).toString(),
        sol: String(accounts[0]?.lamports ?? 0),
        shares: position?.shares.map(String) ?? null,
        remaining: role
          ? allowance(
              role.actions,
              mint,
              BigInt(boardAccount.context.slot),
            ).toString()
          : '0',
      });
    }
    const commands = owner ? ownerCommands(this.state, owner) : [];
    return {
      owner,
      slot: boardAccount.context.slot,
      program: this.program.toBase58(),
      mint: mint.toBase58(),
      market: {
        trades: board.trades.toString(),
        prices: board.prices.map(String),
        previous: board.previous.map(String),
        history: board.history,
      },
      vaults,
      activity: commands.map(
        ({ transaction: _privatePayload, ...command }) => command,
      ),
    };
  }

  async prepare(
    owner: string,
    agent: number,
    kind: Command['kind'],
  ): Promise<Command> {
    if (!this.client)
      throw new Error('Connect your project with Swig MCP before trading.');
    if ((await this.rpc.getGenesisHash()) !== DEVNET_GENESIS)
      throw new Error('This app only operates on Solana Devnet.');
    const setup = this.state.getAttempt(owner, agent);
    const key = this.keys[agent];
    if (
      !setup ||
      setup.step.kind !== 'ready' ||
      !key ||
      setup.agent !== key.publicKey.toBase58()
    )
      throw new Error('Activate this agent first.');
    const pending = ownerCommands(this.state, owner).find(
      (command) =>
        command.agent === agent &&
        ['sign', 'submit', 'confirm'].includes(command.status),
    );
    if (pending) {
      if (pending.kind !== kind)
        throw new Error(
          'Resume the pending transaction before starting another action.',
        );
      return pending;
    }
    if (this.paused(owner, agent) && (kind === 'trade' || kind === 'probe'))
      throw new Error('This agent is paused. Resume it before trading.');
    const wallet = new PublicKey(setup.walletAddress);
    const { market, mint, portfolio, cash } = marketAddresses(
      this.program,
      wallet,
    );
    if (!portfolio || !cash) throw new Error('Missing portfolio addresses.');
    const swig = await fetchSwig(
      this.rpc,
      new PublicKey(setup.swigConfigAddress),
      { commitment: 'confirmed' },
    );
    if (!(await getSwigWalletAddress(swig)).equals(wallet))
      throw new Error('Wallet address mismatch.');
    const role = swig.findRolesByEd25519SignerPk(key.publicKey)[0];
    const root = swig.findRoleById(0);
    if (
      !root ||
      !swig
        .findRolesByEd25519SignerPk(new PublicKey(owner))
        .some((candidate) => candidate.id === 0) ||
      !role
    )
      throw new Error('The owner or agent role is no longer available.');
    allowance(role.actions, mint, BigInt(await this.rpc.getSlot('confirmed')));
    const payerInfo = await this.client.paymaster.getBalance({
      network: 'devnet',
      kind: 'api',
    });
    if (!payerInfo.configured || BigInt(payerInfo.balanceLamports) === 0n)
      throw new Error('Fund the project Devnet paymaster before continuing.');
    const payer = new PublicKey(payerInfo.address);
    let instructions;
    let order: Command['order'];
    if (kind === 'revoke') {
      instructions = await getRemoveAuthorityInstructions(swig, 0, role.id, {
        payer,
      });
      this.pause(owner, agent, true);
    } else if (kind === 'join') {
      if (await this.rpc.getAccountInfo(portfolio))
        throw new Error('This vault already received its practice tokens.');
      instructions = [
        createAssociatedTokenAccountIdempotentInstruction(
          payer,
          cash,
          wallet,
          mint,
        ),
        ...(await getSignInstructions(
          swig,
          role.id,
          [joinInstruction(this.program, payer, wallet)],
          false,
          { payer },
        )),
      ];
    } else {
      const accounts = await this.rpc.getMultipleAccountsInfo([
        market,
        portfolio,
        cash,
      ]);
      const [boardAccount, positionAccount, cashAccount] = accounts;
      if (
        !boardAccount ||
        !positionAccount ||
        !cashAccount ||
        !boardAccount.owner.equals(this.program) ||
        !positionAccount.owner.equals(this.program)
      )
        throw new Error('Claim practice tokens before trading.');
      const board = decodeMarket(boardAccount.data);
      const position = decodePortfolio(positionAccount.data, wallet);
      const ranked = board.prices
        .map((price, i) => ({
          asset: i,
          change: price - (board.previous[i] ?? price),
        }))
        .sort((a, b) =>
          a.change === b.change
            ? a.asset - b.asset
            : a.change > b.change
              ? -1
              : 1,
        );
      const asset =
        kind === 'probe'
          ? 0
          : agent === 0
            ? (ranked[0]?.asset ?? 0)
            : agent === 1
              ? (ranked[9]?.asset ?? 0)
              : randomInt(10);
      const price = board.prices[asset];
      if (!price) throw new Error('Unknown market asset.');
      const owned = position.shares[asset] ?? 0n;
      const buy =
        kind === 'probe' || owned === 0n || position.trades % 2n === 0n;
      const quantity =
        kind === 'probe' ? (300_000_000n + price - 1n) / price : 1n;
      const quote = quantity * price;
      // Bound each quote to 5%; concurrency can reject it without unapproved spending.
      const limit = buy ? (quote * 105n) / 100n : (quote * 95n) / 100n;
      const balance = unpackAccount(cash, cashAccount);
      if (buy && balance.amount < limit)
        throw new Error('Not enough PLAY for this order. Sell shares first.');
      order = {
        asset,
        buy,
        quantity: String(quantity),
        limit: String(limit),
        nonce: String(position.trades + 1n),
      };
      instructions = await getSignInstructions(
        swig,
        role.id,
        [
          tradeInstruction(this.program, wallet, {
            asset,
            buy,
            quantity,
            limit,
            nonce: position.trades + 1n,
          }),
        ],
        false,
        { payer },
      );
    }
    const blockhash = await this.rpc.getLatestBlockhash('confirmed');
    const tx = new VersionedTransaction(
      new TransactionMessage({
        payerKey: payer,
        recentBlockhash: blockhash.blockhash,
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 500_000 }),
          ...instructions,
        ],
      }).compileToV0Message(),
    );
    if (kind !== 'revoke') tx.sign([key]);
    const command: Command = {
      id: randomUUID(),
      owner,
      agent,
      kind,
      status: kind === 'revoke' ? 'sign' : 'submit',
      transaction: Buffer.from(tx.serialize()).toString('base64'),
      message:
        kind === 'revoke'
          ? 'Approve revocation in Phantom.'
          : 'Ready to submit.',
      createdAt: Date.now(),
      lastValidBlockHeight: blockhash.lastValidBlockHeight,
      order,
    };
    // Simulate the real deployed Swig program. A rejected simulation is never
    // presented as a confirmed transaction or sent to the sponsor.
    if (kind !== 'revoke') {
      const simulation = await this.rpc.simulateTransaction(tx, {
        commitment: 'confirmed',
        sigVerify: false,
      });
      if (simulation.value.err) {
        command.status = 'rejected';
        command.limitRejected =
          kind === 'probe' &&
          !!simulation.value.logs?.includes(
            `Program ${this.program.toBase58()} success`,
          ) &&
          !!simulation.value.logs?.some(
            (line) =>
              line.startsWith(
                'Program swigypWHEksbC64pWKwah1WTeh9JXwx8H1rJHLdbQMB failed:',
              ) && line.includes('insufficient funds'),
          );
        command.message = command.limitRejected
          ? 'Swig rejected the 300+ PLAY order: allowance exceeded. Devnet simulation only; no trade submitted.'
          : `Rejected in Devnet simulation; nothing submitted. ${JSON.stringify(simulation.value.err)}`;
        if (kind === 'probe' && !command.limitRejected)
          this.pause(owner, agent, true);
      } else if (kind === 'probe') {
        command.status = 'rejected';
        command.message =
          'The over-limit probe unexpectedly passed simulation. Trading stopped for policy review.';
        this.pause(owner, agent, true);
      }
    }
    saveCommand(this.state, command);
    return command;
  }

  async advance(
    command: Command,
    signedTransaction?: string,
  ): Promise<Command> {
    if (!this.client)
      throw new Error('Connect your project with Swig MCP before trading.');
    if ((await this.rpc.getGenesisHash()) !== DEVNET_GENESIS)
      throw new Error('This app only operates on Solana Devnet.');
    if (command.status === 'sign' && !signedTransaction) {
      const unsigned = VersionedTransaction.deserialize(
        Buffer.from(command.transaction, 'base64'),
      );
      if (
        !(
          await this.rpc.isBlockhashValid(unsigned.message.recentBlockhash, {
            commitment: 'confirmed',
          })
        ).value
      ) {
        command = {
          ...command,
          status: 'rejected',
          message:
            'Approval expired before submission. Prepare revocation again.',
        };
        saveCommand(this.state, command);
      }
    }
    if (command.status === 'sign' && signedTransaction) {
      const original = VersionedTransaction.deserialize(
        Buffer.from(command.transaction, 'base64'),
      );
      const signed = VersionedTransaction.deserialize(
        Buffer.from(signedTransaction, 'base64'),
      );
      const ownerIndex = signed.message.staticAccountKeys
        .slice(0, signed.message.header.numRequiredSignatures)
        .findIndex((key) => key.toBase58() === command.owner);
      const signature = signed.signatures[ownerIndex];
      if (
        !Buffer.from(original.message.serialize()).equals(
          Buffer.from(signed.message.serialize()),
        ) ||
        !signature ||
        !verifyEd25519(
          command.owner,
          original.message.serialize(),
          signature,
        ) ||
        signed.signatures[0]?.some((byte) => byte !== 0)
      )
        throw new Error(
          'Owner signature does not match the prepared revocation.',
        );
      if (
        !(
          await this.rpc.isBlockhashValid(original.message.recentBlockhash, {
            commitment: 'confirmed',
          })
        ).value
      ) {
        command = {
          ...command,
          status: 'rejected',
          message:
            'Approval expired without submission. Prepare revocation again.',
        };
      } else
        command = {
          ...command,
          status: 'submit',
          transaction: signedTransaction,
          message: 'Submitting revocation.',
        };
      saveCommand(this.state, command);
    } else if (signedTransaction)
      throw new Error('No owner signature is expected.');
    if (command.status === 'submit') {
      // The exact signed bytes and idempotency key are already durable. On any
      // uncertain response, leave this checkpoint intact and retry only it.
      const receipt = await this.client.transactions.sponsor({
        network: 'devnet',
        transaction: command.transaction,
        idempotencyKey: command.id,
      });
      command = {
        ...command,
        status: 'confirm',
        signature: receipt.signature,
        message: 'Submitted. Waiting for Devnet confirmation.',
      };
      saveCommand(this.state, command);
    }
    if (command.status === 'confirm' && command.signature) {
      const status = (
        await this.rpc.getSignatureStatuses([command.signature], {
          searchTransactionHistory: true,
        })
      ).value[0];
      if (
        status?.confirmationStatus === 'confirmed' ||
        status?.confirmationStatus === 'finalized'
      ) {
        command = {
          ...command,
          status: status.err ? 'rejected' : 'confirmed',
          message: status.err
            ? `Rejected on Devnet: ${JSON.stringify(status.err)}`
            : 'Confirmed on Devnet.',
        };
        saveCommand(this.state, command);
      } else if (!status && command.lastValidBlockHeight !== undefined) {
        // The finalized chain has passed the transaction lifetime. Recheck the
        // full signature history after that boundary before releasing the job.
        const height = await this.rpc.getBlockHeight('finalized');
        if (height > command.lastValidBlockHeight) {
          const finalStatus = (
            await this.rpc.getSignatureStatuses([command.signature], {
              searchTransactionHistory: true,
            })
          ).value[0];
          if (!finalStatus) {
            command = {
              ...command,
              status: 'rejected',
              message:
                'Transaction expired without landing. No trade was confirmed; prepare a new action.',
            };
            saveCommand(this.state, command);
          }
        }
      }
    }
    return command;
  }
}
