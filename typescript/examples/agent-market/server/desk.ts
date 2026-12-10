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
  Swig,
  SWIG_PROGRAM_ADDRESS_STRING,
  getRemoveAuthorityInstructions,
  getSignInstructions,
  getSwigWalletAddress,
  Actions,
  AuthorityType,
  ReservationV1,
  createEd25519AuthorityInfo,
  getAddAuthorityInstructions,
  getCreateSwigInstructionBuilder,
  findSwigPda,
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
  getCreateV1InstructionDataCodec,
  SwigInstructionDiscriminator,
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
import {
  type Command,
  ownerCommands,
  saveCommand,
  agentHistory,
  confirmedSlot,
} from './commands';
import { DemoState, appWalletSchema, type SelectedWallet } from './state';
import {
  loadWalletPolicy,
  validateMarketPolicy,
  validateWalletPolicy,
} from './policy';
import { getCommand } from './commands';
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

export function managingRole(swig: Swig, owner: string) {
  const role = swig
    .findRolesByEd25519SignerPk(new PublicKey(owner))
    .find(
      (candidate) =>
        candidate.authority.type === AuthorityType.Ed25519 &&
        (candidate.actions.isRoot() || candidate.actions.canManageAuthority()),
    );
  if (!role)
    throw new Error(
      'This Phantom account cannot manage roles on this Swig wallet.',
    );
  return role;
}

export class TradingDesk {
  readonly busy = new Set<string>();

  constructor(
    readonly client: SwigClient | null,
    readonly rpc: Connection,
    readonly program: PublicKey,
    readonly state: DemoState,
    readonly keys: Keypair[],
    readonly policyId = '',
    readonly walletTemplateId = '',
    readonly roleTemplateIds?: readonly string[],
    readonly manager?: Keypair,
  ) {
    state.db.exec(
      'CREATE TABLE IF NOT EXISTS agent_settings (owner TEXT NOT NULL, agent INTEGER NOT NULL, paused INTEGER NOT NULL, PRIMARY KEY(owner, agent))',
    );
  }

  async create(owner: string): Promise<Command> {
    if (!this.client || !this.walletTemplateId || !this.manager)
      throw new Error(
        'Select your saved workshop wallet policy through Swig MCP and run setup.',
      );
    if ((await this.rpc.getGenesisHash()) !== DEVNET_GENESIS)
      throw new Error('This app only operates on Solana Devnet.');
    const manager = this.manager;
    const existing = this.state.appWallet(owner);
    if (existing) {
      const command = getCommand(this.state, owner, existing.creationId);
      if (!command)
        throw new Error('The saved wallet creation receipt is missing.');
      // An old, unsigned Owner-first plan can be retired before switching to
      // Manager setup. Submitted transactions always keep their original receipt.
      if (
        command.status === 'sign' &&
        existing.setup.template.initialRole.name !== 'Manager'
      ) {
        const tx = VersionedTransaction.deserialize(
          Buffer.from(command.transaction, 'base64'),
        );
        if (
          tx.signatures.some((signature) =>
            signature.some((byte) => byte !== 0),
          )
        )
          throw new Error(
            'Resume the signed wallet creation before changing its policy.',
          );
        if (
          await this.rpc.getAccountInfo(
            new PublicKey(existing.config),
            'finalized',
          )
        )
          throw new Error(
            'The original wallet exists. Recover its saved creation before continuing.',
          );
        saveCommand(this.state, {
          ...command,
          status: 'rejected',
          message:
            'Unsigned Owner-first setup replaced by the selected Manager policy.',
        });
      } else if (command.status !== 'rejected') return command;
      if (
        await this.rpc.getAccountInfo(
          new PublicKey(existing.config),
          'finalized',
        )
      )
        throw new Error(
          'The original wallet exists. Recover its saved creation before continuing.',
        );
    }
    if (
      ownerCommands(this.state, owner).some((command) =>
        ['sign', 'submit', 'confirm'].includes(command.status),
      )
    )
      throw new Error(
        'Resume the pending transaction before creating the application wallet.',
      );
    const { mint } = marketAddresses(this.program);
    const template = await loadWalletPolicy(
      this.client,
      this.walletTemplateId,
      mint.toBase58(),
      this.roleTemplateIds,
    );
    const authorities = [
      {
        roleTemplateId: template.initialRole.id,
        authority: {
          ed25519: { publicKey: this.manager.publicKey.toBase58() },
        },
      },
      ...template.additionalRoles.map((role, i) => {
        const publicKey =
          i === 0 ? owner : this.keys[i - 1]?.publicKey.toBase58();
        if (!publicKey)
          throw new Error(
            'Each agent must have its own server key, distinct from the owner.',
          );
        return {
          roleTemplateId: role.id,
          authority: { ed25519: { publicKey } },
        };
      }),
    ];
    if (
      new Set(authorities.map((binding) => binding.authority.ed25519.publicKey))
        .size !== 5
    )
      throw new Error(
        'Owner, Manager and agent signing keys must be distinct.',
      );
    const payer = await this.client.paymaster.getBalance({
      network: 'devnet',
      kind: 'api',
    });
    if (!payer.configured || BigInt(payer.balanceLamports) === 0n)
      throw new Error(
        'Fund the project Devnet paymaster before creating the wallet.',
      );
    const created = await this.client.wallets.create({
      network: 'devnet',
      feePayer: payer.address,
      policyId: template.id,
      roleAuthorities: authorities,
    });
    const prepared = created.creationTransaction;
    if (
      !prepared ||
      !created.templateSetup ||
      created.transactions.length !== 1 ||
      prepared.network !== 'devnet' ||
      prepared.kind !== 'create-swig-wallet' ||
      prepared.signatureRequests.length ||
      prepared.participantSetApprovalPlan ||
      created.templateSetup.template.id !== template.id
    )
      throw new Error(
        'The saved policy returned an unsupported wallet creation plan.',
      );
    validateWalletPolicy(created.templateSetup.template, mint.toBase58());
    if (
      JSON.stringify(created.templateSetup.template) !==
        JSON.stringify(template) ||
      created.templateSetup.authorities.length !== authorities.length ||
      authorities.some(
        (expected) =>
          !created.templateSetup?.authorities.some(
            (actual) =>
              actual.roleTemplateId === expected.roleTemplateId &&
              'ed25519' in actual.authority &&
              actual.authority.ed25519.publicKey ===
                expected.authority.ed25519.publicKey,
          ),
      )
    )
      throw new Error(
        'The wallet policy or its authority bindings changed during preparation.',
      );
    const preparedTx = VersionedTransaction.deserialize(
      Buffer.from(prepared.transaction, 'base64'),
    );
    const required = preparedTx.message.staticAccountKeys.slice(
      0,
      preparedTx.message.header.numRequiredSignatures,
    );
    if (
      required[0]?.toBase58() !== payer.address ||
      required.some(
        (key) =>
          key.toBase58() !== payer.address && !key.equals(manager.publicKey),
      ) ||
      preparedTx.signatures.some((signature) =>
        signature.some((byte) => byte !== 0),
      )
    )
      throw new Error(
        'Wallet creation must be unsigned and require only the paymaster and backend Manager.',
      );
    const preparedInstructions = TransactionMessage.decompile(
      preparedTx.message,
    ).instructions;
    const creation = preparedInstructions.find(
      (instruction) =>
        instruction.programId.toBase58() === SWIG_PROGRAM_ADDRESS_STRING &&
        instruction.data.length >= 2 &&
        instruction.data.readUInt16LE(0) ===
          SwigInstructionDiscriminator.CreateV1,
    );
    if (!creation)
      throw new Error(
        'The prepared transaction has no Swig creation instruction.',
      );
    const decoded = getCreateV1InstructionDataCodec().decoder.decode(
      creation.data,
    );
    const id = Uint8Array.from(decoded.id);
    const config = findSwigPda(id);
    const managerActions = Actions.set().manageAuthority().get();
    // Build exactly the saved policy, including its additional roles, atomically.
    // Hosted preparation may append a project role that is not in this template.
    const builder = getCreateSwigInstructionBuilder({
      payer: new PublicKey(payer.address),
      swigAddress: config,
      id,
      authorityInfo: createEd25519AuthorityInfo(this.manager.publicKey),
      actions: managerActions,
      options: {},
    });
    for (const [index, role] of template.additionalRoles.entries()) {
      const binding = authorities[index + 1];
      if (!binding) throw new Error('Missing policy authority.');
      const actions =
        role.name === 'Owner'
          ? Actions.set().all().get()
          : Actions.set()
              .programAll()
              .tokenRecurringLimit({
                mint,
                recurringAmount: AGENT_BUDGET,
                window: WINDOW,
              })
              .get();
      builder.addAuthority(
        createEd25519AuthorityInfo(
          new PublicKey(binding.authority.ed25519.publicKey),
        ),
        actions,
      );
    }
    const instructions = await builder.getInstructions();
    const expectedCreation = instructions[0];
    if (
      !expectedCreation ||
      !creation.data.equals(expectedCreation.data) ||
      config.toBase58() !== created.wallet.swigConfigAddress ||
      expectedCreation.keys[2]?.pubkey.toBase58() !==
        created.wallet.walletAddress
    )
      throw new Error(
        'The prepared creation does not match the Manager policy.',
      );
    const blockhash = await this.rpc.getLatestBlockhash('confirmed');
    const tx = new VersionedTransaction(
      new TransactionMessage({
        payerKey: new PublicKey(payer.address),
        recentBlockhash: blockhash.blockhash,
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 500_000 }),
          ...instructions,
        ],
      }).compileToV0Message(),
    );
    tx.sign([this.manager]);
    const command: Command = {
      id: randomUUID(),
      owner,
      agent: 0,
      kind: 'create',
      wallet: created.wallet.walletAddress,
      config: created.wallet.swigConfigAddress,
      status: 'submit',
      transaction: Buffer.from(tx.serialize()).toString('base64'),
      message:
        'Creating your wallet and installing Owner, Scout, Sage and Spark with the backend Manager.',
      createdAt: Date.now(),
      lastValidBlockHeight: blockhash.lastValidBlockHeight,
    };
    const record = appWalletSchema.parse({
      owner,
      wallet: command.wallet,
      config: command.config,
      creationId: command.id,
      setup: created.templateSetup,
    });
    this.state.db.exec('BEGIN IMMEDIATE');
    try {
      if (!existing)
        this.state.db
          .prepare('DELETE FROM agent_settings WHERE owner = ?')
          .run(owner);
      this.state.saveAppWallet(record);
      saveCommand(this.state, command);
      this.state.db.exec('COMMIT');
    } catch (error) {
      this.state.db.exec('ROLLBACK');
      throw error;
    }
    return command;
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

  async discover(owner: string): Promise<SelectedWallet[]> {
    if (!this.client) throw new Error('Connect your developer project first.');
    const pocket = await ReservationV1.create({
      programId: new PublicKey(SWIG_PROGRAM_ADDRESS_STRING),
      authorityType: AuthorityType.Ed25519,
      publicKey: new PublicKey(owner).toBytes(),
      addressOptions: { accountIndex: 0 },
    }).addresses();
    const selected = this.state.selectedWallet(owner);
    const project = await this.client.getProjectSummary({ network: 'devnet' });
    const candidates = [
      ...new Set([
        ...ownerCommands(this.state, owner).flatMap((command) =>
          ['sign', 'submit', 'confirm'].includes(command.status) &&
          command.config
            ? [command.config]
            : [],
        ),
        ...(selected ? [selected.config] : []),
        ...(process.env.SWIG_WALLET_CONFIG
          ? [process.env.SWIG_WALLET_CONFIG]
          : []),
        pocket.swigAddress.toBase58(),
        ...this.state.knownWallets(owner).map((wallet) => wallet.config),
        ...project.recentWallets
          .filter((wallet) => wallet.active)
          .map((wallet) => wallet.swigConfigAddress),
      ]),
    ];
    const configs = candidates.map((address) => new PublicKey(address));
    const accounts = await this.rpc.getMultipleAccountsInfo(
      configs,
      'confirmed',
    );
    const wallets: SelectedWallet[] = [];
    for (const [i, config] of configs.entries()) {
      const info = accounts[i];
      if (
        !info ||
        !info.owner.equals(new PublicKey(SWIG_PROGRAM_ADDRESS_STRING)) ||
        info.data[0] === 255
      )
        continue;
      const swig = Swig.fromRawAccountData(config, info.data);
      if (
        !swig
          .findRolesByEd25519SignerPk(new PublicKey(owner))
          .some(
            (role) =>
              role.authority.type === AuthorityType.Ed25519 &&
              (role.actions.isRoot() || role.actions.canManageAuthority()),
          )
      )
        continue;
      wallets.push({
        config: config.toBase58(),
        wallet: (await getSwigWalletAddress(swig)).toBase58(),
      });
    }
    return wallets;
  }

  async select(owner: string, address: string): Promise<SelectedWallet> {
    const config = new PublicKey(address);
    const pending = ownerCommands(this.state, owner).filter((command) =>
      ['sign', 'submit', 'confirm'].includes(command.status),
    );
    // Old versions could have one pending transaction per separate wallet.
    // Permit selecting those original wallets so every receipt can be recovered.
    if (
      pending.length &&
      !pending.some((command) => command.config === address)
    )
      throw new Error(
        'Finish or cancel the pending wallet action before switching wallets.',
      );
    const swig = await this.readWallet(owner, config);
    managingRole(swig, owner);
    const selected = {
      config: config.toBase58(),
      wallet: (await getSwigWalletAddress(swig)).toBase58(),
    };
    this.state.selectWallet(owner, selected);
    return selected;
  }

  private async readWallet(
    owner: string,
    config: PublicKey,
    minimumSlot = 0,
  ): Promise<Swig> {
    const info = await this.rpc.getAccountInfo(config, {
      commitment: 'confirmed',
      minContextSlot: Math.max(
        minimumSlot,
        confirmedSlot(this.state, owner, config.toBase58()),
      ),
    });
    if (
      !info?.owner.equals(new PublicKey(SWIG_PROGRAM_ADDRESS_STRING)) ||
      info.data[0] === 255
    )
      throw new Error('Invalid Swig configuration.');
    return Swig.fromRawAccountData(config, info.data);
  }

  async snapshot(owner: string | null) {
    const { market, mint } = marketAddresses(this.program);
    const selected = owner ? this.state.selectedWallet(owner) : null;
    const addresses = [market];
    const location = selected
      ? marketAddresses(this.program, new PublicKey(selected.wallet))
      : null;
    if (selected && location?.cash && location.portfolio)
      addresses.push(
        new PublicKey(selected.wallet),
        location.cash,
        location.portfolio,
        new PublicKey(selected.config),
      );
    // Cash, positions, market and all role allowances come from one bank snapshot.
    const batch = await this.rpc.getMultipleAccountsInfoAndContext(addresses, {
      commitment: 'confirmed',
      minContextSlot:
        owner && selected
          ? confirmedSlot(this.state, owner, selected.config)
          : 0,
    });
    const boardAccount = batch.value[0];
    if (!boardAccount?.owner.equals(this.program))
      throw new Error('The shared market has not been initialized.');
    const board = decodeMarket(boardAccount.data);
    let wallet = null;
    let swig: Swig | null = null;
    if (selected && owner && location?.cash && location.portfolio) {
      const config = batch.value[4];
      if (!config?.owner.equals(new PublicKey(SWIG_PROGRAM_ADDRESS_STRING)))
        throw new Error('Invalid Swig configuration.');
      swig = Swig.fromRawAccountData(
        new PublicKey(selected.config),
        config.data,
      );
      managingRole(swig, owner);
      const address = new PublicKey(selected.wallet);
      if (!(await getSwigWalletAddress(swig)).equals(address))
        throw new Error('Wallet address mismatch.');
      const cashAccount = batch.value[2];
      const portfolioAccount = batch.value[3];
      if (portfolioAccount && !portfolioAccount.owner.equals(this.program))
        throw new Error('Invalid portfolio owner.');
      const position = portfolioAccount
        ? decodePortfolio(portfolioAccount.data, address)
        : null;
      const balance = cashAccount
        ? unpackAccount(location.cash, cashAccount)
        : null;
      if (
        balance &&
        (!balance.owner.equals(address) || !balance.mint.equals(mint))
      )
        throw new Error('Invalid cash account.');
      wallet = {
        ...selected,
        cash: (balance?.amount ?? 0n).toString(),
        sol: String(batch.value[1]?.lamports ?? 0),
        shares: position?.shares.map(String) ?? null,
      };
    }
    const commands = owner
      ? ownerCommands(this.state, owner).filter(
          (command) =>
            command.config === selected?.config ||
            ['sign', 'submit', 'confirm'].includes(command.status),
        )
      : [];
    const application = owner ? this.state.appWallet(owner) : null;
    const installedAtCreation =
      application?.config === selected?.config &&
      application?.setup.template.initialRole.name === 'Manager';
    const managerBinding = installedAtCreation
      ? application?.setup.authorities.find(
          (binding) =>
            binding.roleTemplateId ===
            application.setup.template.initialRole.id,
        )
      : undefined;
    const managerRoles =
      managerBinding && swig
        ? swig.findRolesByEd25519SignerPk(
            new PublicKey(managerBinding.authority.ed25519.publicKey),
          )
        : [];
    if (
      managerRoles.length > 1 ||
      managerRoles.some(
        (role) =>
          role.authority.type !== AuthorityType.Ed25519 ||
          !Buffer.from(role.actions.bytes()).equals(
            Buffer.from(Actions.set().manageAuthority().get().bytes()),
          ),
      )
    )
      throw new Error('The on-chain Manager policy has changed.');
    const roles = agents.map((agent) => {
      const key = this.keys[agent.id];
      if (!key) throw new Error('Agent keys are missing. Run npm run setup.');
      const matching = swig?.findRolesByEd25519SignerPk(key.publicKey) ?? [];
      if (
        matching.length > 1 ||
        matching.some((role) => role.authority.type !== AuthorityType.Ed25519)
      )
        throw new Error(
          'The agent has an unexpected authority. Review its permissions.',
        );
      const role = matching[0];
      const history =
        owner && selected
          ? agentHistory(this.state, owner, selected.config, agent.id)
          : null;
      return {
        id: agent.id,
        publicKey: key.publicKey.toBase58(),
        paused: owner ? this.paused(owner, agent.id) : false,
        state: role
          ? wallet?.shares
            ? ('ready' as const)
            : ('unfunded' as const)
          : history?.previouslyGranted || installedAtCreation
            ? ('revoked' as const)
            : ('inactive' as const),
        roleId: role?.id ?? null,
        remaining: role
          ? allowance(role.actions, mint, BigInt(batch.context.slot)).toString()
          : null,
        trades: history?.trades ?? 0,
      };
    });
    return {
      owner,
      applicationWallet:
        !!owner &&
        !!selected &&
        this.state.appWallet(owner)?.config === selected.config,
      slot: batch.context.slot,
      program: this.program.toBase58(),
      mint: mint.toBase58(),
      market: {
        trades: board.trades.toString(),
        prices: board.prices.map(String),
        previous: board.previous.map(String),
        history: board.history,
      },
      wallet,
      manager: managerBinding
        ? {
            publicKey: managerBinding.authority.ed25519.publicKey,
            roleId: managerRoles[0]?.id ?? null,
          }
        : null,
      agents: roles,
      activity: commands.map(
        ({ transaction: _privatePayload, ...command }) => command,
      ),
    };
  }

  async prepare(
    owner: string,
    agent: number,
    kind: Exclude<Command['kind'], 'create'>,
  ): Promise<Command> {
    if (!this.client)
      throw new Error('Connect your project with Swig MCP before trading.');
    if ((await this.rpc.getGenesisHash()) !== DEVNET_GENESIS)
      throw new Error('This app only operates on Solana Devnet.');
    const selected = this.state.selectedWallet(owner);
    const key = this.keys[agent];
    if (!selected || !key)
      throw new Error('Connect an existing Swig wallet first.');
    const pending = ownerCommands(this.state, owner).filter((command) =>
      ['sign', 'submit', 'confirm'].includes(command.status),
    );
    if (pending.length) {
      const same = pending.find(
        (command) =>
          command.kind === kind &&
          command.agent === agent &&
          command.config === selected.config,
      );
      if (same) return same;
      throw new Error(
        'Resume the pending transaction before starting another action.',
      );
    }
    if (this.paused(owner, agent) && (kind === 'trade' || kind === 'probe'))
      throw new Error('This agent is paused. Resume it before trading.');
    const wallet = new PublicKey(selected.wallet);
    const { market, mint, portfolio, cash } = marketAddresses(
      this.program,
      wallet,
    );
    if (!portfolio || !cash) throw new Error('Missing portfolio addresses.');
    const swig = await this.readWallet(owner, new PublicKey(selected.config));
    if (!(await getSwigWalletAddress(swig)).equals(wallet))
      throw new Error('Wallet address mismatch.');
    const root = managingRole(swig, owner);
    const application = this.state.appWallet(owner);
    const managerBinding =
      application?.config === selected.config &&
      application.setup.template.initialRole.name === 'Manager'
        ? application.setup.authorities.find(
            (binding) =>
              binding.roleTemplateId ===
              application.setup.template.initialRole.id,
          )
        : undefined;
    if (kind === 'revoke-manager' && !managerBinding)
      throw new Error('This wallet has no application Manager.');
    const target =
      kind === 'revoke-manager' && managerBinding
        ? new PublicKey(managerBinding.authority.ed25519.publicKey)
        : key.publicKey;
    const matching = swig.findRolesByEd25519SignerPk(target);
    if (
      matching.length > 1 ||
      matching.some((role) => role.authority.type !== AuthorityType.Ed25519)
    )
      throw new Error('Review the agent authority before continuing.');
    const role = matching[0];
    if (kind === 'grant') {
      if (role)
        throw new Error(
          'This agent already has a role. Refresh its permissions.',
        );
      if (key.publicKey.toBase58() === owner)
        throw new Error('Owner and agent keys must differ.');
    } else {
      if (!role) throw new Error('The agent role is no longer available.');
      if (kind !== 'revoke-manager')
        allowance(
          role.actions,
          mint,
          BigInt(await this.rpc.getSlot('confirmed')),
        );
    }
    const payerInfo = await this.client.paymaster.getBalance({
      network: 'devnet',
      kind: 'api',
    });
    if (!payerInfo.configured || BigInt(payerInfo.balanceLamports) === 0n)
      throw new Error('Fund the project Devnet paymaster before continuing.');
    const payer = new PublicKey(payerInfo.address);
    let instructions;
    let order: Command['order'];
    const ownerApproval =
      kind === 'grant' || kind === 'revoke' || kind === 'revoke-manager';
    if (kind === 'grant') {
      const application = this.state.appWallet(owner);
      const savedRole =
        application?.config === selected.config
          ? application.setup.template.additionalRoles.find(
              (role) => role.name === agents[agent]?.name,
            )
          : undefined;
      validateMarketPolicy(
        savedRole ?? (await this.client.roleTemplates.get(this.policyId)),
        mint.toBase58(),
      );
      if (
        savedRole &&
        !application?.setup.authorities.some(
          (binding) =>
            binding.roleTemplateId === savedRole.id &&
            binding.authority.ed25519.publicKey === key.publicKey.toBase58(),
        )
      )
        throw new Error(
          'The saved agent key does not match the wallet policy setup.',
        );
      const actions = Actions.set()
        .programAll()
        .tokenRecurringLimit({
          mint,
          recurringAmount: AGENT_BUDGET,
          window: WINDOW,
        })
        .get();
      instructions = await getAddAuthorityInstructions(
        swig,
        root.id,
        createEd25519AuthorityInfo(key.publicKey),
        actions,
        { payer },
      );
    } else if ((kind === 'revoke' || kind === 'revoke-manager') && role) {
      instructions = await getRemoveAuthorityInstructions(
        swig,
        root.id,
        role.id,
        {
          payer,
        },
      );
    } else if (kind === 'join' && role) {
      if (await this.rpc.getAccountInfo(portfolio))
        throw new Error('This wallet already received its practice tokens.');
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
    } else if (role) {
      const accounts = await this.rpc.getMultipleAccountsInfo(
        [market, portfolio, cash],
        {
          commitment: 'confirmed',
          minContextSlot: confirmedSlot(this.state, owner, selected.config),
        },
      );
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
    if (!instructions) throw new Error('The agent role is unavailable.');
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
    if (!ownerApproval) tx.sign([key]);
    const command: Command = {
      id: randomUUID(),
      owner,
      agent,
      kind,
      wallet: selected.wallet,
      config: selected.config,
      status: ownerApproval ? 'sign' : 'submit',
      transaction: Buffer.from(tx.serialize()).toString('base64'),
      message: ownerApproval
        ? kind === 'grant'
          ? 'Approve the agent role in Phantom.'
          : 'Approve revocation in Phantom.'
        : 'Ready to submit.',
      createdAt: Date.now(),
      lastValidBlockHeight: blockhash.lastValidBlockHeight,
      order,
    };
    // Simulate the real deployed Swig program. A rejected simulation is never
    // presented as a confirmed transaction or sent to the sponsor.
    if (!ownerApproval) {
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
    const firstCreationConfirmation =
      command.kind === 'create' && command.status !== 'confirmed';
    const selected =
      command.kind === 'create'
        ? this.state.appWallet(command.owner)
        : this.state.selectedWallet(command.owner);
    if (
      !selected ||
      command.config !== selected.config ||
      command.wallet !== selected.wallet
    )
      throw new Error(
        'This transaction belongs to a different wallet. Restore that selection before resuming.',
      );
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
            'Approval expired before submission. Prepare the owner action again.',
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
          'Owner signature does not match the prepared owner action.',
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
            'Approval expired without submission. Prepare the owner action again.',
        };
      } else
        command = {
          ...command,
          status: 'submit',
          transaction: signedTransaction,
          message: 'Submitting the approved owner action.',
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
          confirmedSlot: status.err ? undefined : status.slot,
          message: status.err
            ? `Rejected on Devnet: ${JSON.stringify(status.err)}`
            : 'Confirmed on Devnet.',
        };
        if (command.kind !== 'create' || command.status !== 'confirmed')
          saveCommand(this.state, command);
      } else if (!status && command.lastValidBlockHeight !== undefined) {
        // Release only after the finalized chain passes this exact blockhash's
        // lifetime, then recheck full signature history.
        const expired =
          (await this.rpc.getBlockHeight('finalized')) >
          command.lastValidBlockHeight;
        if (expired) {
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
    if (
      command.kind === 'create' &&
      command.status === 'confirmed' &&
      command.config &&
      command.wallet
    ) {
      const wallet = await this.readWallet(
        command.owner,
        new PublicKey(command.config),
        command.confirmedSlot,
      );
      const root = managingRole(wallet, command.owner);
      if (
        !root.actions.isRoot() ||
        (await getSwigWalletAddress(wallet)).toBase58() !== command.wallet
      )
        throw new Error(
          'The confirmed application wallet does not match its owner policy.',
        );
      const application = this.state.appWallet(command.owner);
      if (
        firstCreationConfirmation &&
        application?.setup.template.initialRole.name === 'Manager'
      ) {
        if (wallet.roles.length !== 5)
          throw new Error(
            'Wallet creation did not install exactly the five saved roles.',
          );
        for (const binding of application.setup.authorities) {
          const roles = wallet.findRolesByEd25519SignerPk(
            new PublicKey(binding.authority.ed25519.publicKey),
          );
          const role = roles[0];
          const saved = [
            application.setup.template.initialRole,
            ...application.setup.template.additionalRoles,
          ].find((role) => role.id === binding.roleTemplateId);
          if (
            roles.length !== 1 ||
            !role ||
            !saved ||
            role.authority.type !== AuthorityType.Ed25519
          )
            throw new Error(
              'Wallet creation installed an unexpected authority.',
            );
          if (saved.name === 'Manager') {
            if (
              !Buffer.from(role.actions.bytes()).equals(
                Buffer.from(Actions.set().manageAuthority().get().bytes()),
              )
            )
              throw new Error(
                'Wallet creation installed unexpected Manager permissions.',
              );
          } else if (saved.name === 'Owner') {
            if (!role.actions.isRoot() || role.actions.count !== 1)
              throw new Error(
                'Wallet creation installed unexpected Owner permissions.',
              );
          } else
            allowance(
              role.actions,
              marketAddresses(this.program).mint,
              BigInt(command.confirmedSlot ?? 0),
            );
        }
      }
      saveCommand(this.state, command);
      this.state.selectWallet(command.owner, {
        config: command.config,
        wallet: command.wallet,
      });
    }
    return command;
  }
}
