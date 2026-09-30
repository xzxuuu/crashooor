import {
  buildCancelWithdraw,
  buildDeposit,
  buildPlaceBet,
  buildRequestWithdraw,
  buildWithdraw,
  deriveGameRound,
  deriveHouseBankroll,
  deriveHouseBankrollVault,
  deriveHsolMint,
  deriveUserBet,
  deriveWithdrawalEscrow,
  deriveWithdrawalRequest,
} from "@crashooor/chain";
import type { ClusterUrl } from "@solana/kit";
import {
  type Address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createSolanaRpc,
  createTransactionMessage,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  type Instruction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionWithSigners,
  type Transaction,
  type TransactionMessageBytesBase64,
  type TransactionModifyingSigner,
  type TransactionWithinSizeLimit,
  type TransactionWithLifetime,
} from "@solana/kit";
import { VersionedTransaction } from "@solana/web3.js";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import type { ActionKind } from "@/state/action-store";

export type TransactionPhase =
  | "idle"
  | "validating"
  | "building"
  | "simulating"
  | "awaiting_signature"
  | "signed"
  | "submitted"
  | "confirmed"
  | "finalized"
  | "rejected"
  | "expired"
  | "unknown";

export type PreparedAction = {
  kind: ActionKind;
  instructions: Instruction[];
  summary: string;
};

export type TransactionRunner = {
  rpcUrl: string;
  signer: TransactionModifyingSigner;
  onPhase: (phase: TransactionPhase, message?: string) => void;
  onSignature?: (signature: string) => void;
};

export class TransactionActionError extends Error {
  constructor(
    message: string,
    readonly phase: Extract<TransactionPhase, "rejected" | "expired" | "unknown">,
  ) {
    super(message);
    this.name = "TransactionActionError";
  }
}

type WalletSignFunction = (transaction: VersionedTransaction) => Promise<VersionedTransaction>;

export function createWalletKitSigner(
  addressValue: string,
  sign: WalletSignFunction,
): TransactionModifyingSigner {
  const signerAddress = addressValue as Address;
  return {
    address: signerAddress,
    modifyAndSignTransactions: async (transactions) => {
      const signed: Array<Transaction & TransactionWithinSizeLimit & TransactionWithLifetime> = [];
      for (const transaction of transactions) {
        const wire = getTransactionEncoder().encode(transaction);
        const versioned = VersionedTransaction.deserialize(new Uint8Array(wire));
        const walletSigned = await sign(versioned);
        const decoded = getTransactionDecoder().decode(new Uint8Array(walletSigned.serialize()));
        const lifetimeConstraint =
          "lifetimeConstraint" in transaction ? transaction.lifetimeConstraint : undefined;
        signed.push({
          ...decoded,
          ...(lifetimeConstraint ? { lifetimeConstraint } : {}),
        } as Transaction & TransactionWithinSizeLimit & TransactionWithLifetime);
      }
      return signed;
    },
  };
}

function signerAccount(signer: TransactionModifyingSigner): {
  address: string;
  signer: TransactionModifyingSigner;
} {
  return { address: String(signer.address), signer };
}

function rpcFor(url: string) {
  return createSolanaRpc(url as ClusterUrl);
}

async function latestMessage(
  instructions: Instruction[],
  signer: TransactionModifyingSigner,
  rpcUrl: string,
) {
  const rpc = rpcFor(rpcUrl);
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (value) => setTransactionMessageFeePayerSigner(signer, value),
    (value) => setTransactionMessageLifetimeUsingBlockhash(blockhash, value),
    (value) => appendTransactionMessageInstructions(instructions, value),
  );
  const transaction = compileTransaction(message);
  const messageBase64 = getBase64Decoder().decode(
    transaction.messageBytes,
  ) as TransactionMessageBytesBase64;
  const fee = await rpc.getFeeForMessage(messageBase64, { commitment: "confirmed" }).send();
  return { rpc, blockhash, transaction, fee };
}

async function waitForStatus(
  rpc: ReturnType<typeof rpcFor>,
  signature: ReturnType<typeof getSignatureFromTransaction>,
  onPhase: TransactionRunner["onPhase"],
): Promise<void> {
  let confirmed = false;
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const { value } = await rpc
      .getSignatureStatuses([signature], { searchTransactionHistory: true })
      .send();
    const status = value[0];
    if (status?.err)
      throw new TransactionActionError("The transaction was rejected by Solana", "rejected");
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
      if (!confirmed) {
        confirmed = true;
        onPhase("confirmed", "Solana confirmed the transaction");
      }
      if (status.confirmationStatus === "finalized") {
        onPhase("finalized", "Solana finalized the transaction");
        return;
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1_200));
  }
  const message = "The transaction status could not be determined before the polling window ended";
  onPhase("unknown", message);
  throw new TransactionActionError(message, "unknown");
}

export async function runPreparedAction(
  action: PreparedAction,
  runner: TransactionRunner,
): Promise<void> {
  try {
    runner.onPhase("building", "Preparing the recent blockhash and transaction");
    const { rpc, transaction, fee } = await latestMessage(
      action.instructions,
      runner.signer,
      runner.rpcUrl,
    );
    void fee;
    runner.onPhase("simulating", "Simulating against the selected cluster");
    const simulation = await rpc
      .simulateTransaction(getBase64EncodedWireTransaction(transaction), {
        commitment: "confirmed",
        encoding: "base64",
        replaceRecentBlockhash: true,
        sigVerify: false,
      })
      .send();
    if (simulation.value.err) {
      throw new TransactionActionError("Simulation rejected this transaction", "rejected");
    }
    runner.onPhase("awaiting_signature", "Review the transaction in your wallet");
    const signed = await signTransactionWithSigners([runner.signer], transaction);
    if (String(signed.messageBytes) !== String(transaction.messageBytes)) {
      throw new TransactionActionError(
        "The wallet returned a transaction with a different message",
        "rejected",
      );
    }
    const signature = getSignatureFromTransaction(signed);
    const signatureText = String(signature);
    runner.onPhase("signed", "Wallet signature received; broadcast has not started");
    runner.onSignature?.(signatureText);
    runner.onPhase("submitted", "Transaction accepted by the RPC for delivery");
    await rpc
      .sendTransaction(getBase64EncodedWireTransaction(signed), {
        encoding: "base64",
        maxRetries: 3n,
        preflightCommitment: "confirmed",
        skipPreflight: false,
      })
      .send();
    await waitForStatus(rpc, signature, runner.onPhase);
  } catch (error) {
    if (error instanceof TransactionActionError) throw error;
    const message = error instanceof Error ? error.message : "Transaction action failed";
    if (/reject|cancel|declin|denied|user/i.test(message))
      throw new TransactionActionError(message, "rejected");
    if (/blockhash|expired|expiry/i.test(message))
      throw new TransactionActionError(message, "expired");
    throw new TransactionActionError(message, "unknown");
  }
}

export async function buildUserAction(
  kind: ActionKind,
  signer: TransactionModifyingSigner,
  input: { amount?: bigint; roundId?: bigint; autoCashoutBps?: number },
): Promise<PreparedAction> {
  const owner = String(signer.address);
  const signerInput = signerAccount(signer);
  if (kind === "deposit") {
    if (!input.amount) throw new Error("Deposit amount is required");
    const [house, vault, mint] = await Promise.all([
      deriveHouseBankroll(),
      deriveHouseBankrollVault(),
      deriveHsolMint(),
    ]);
    const [recipient] = await findAssociatedTokenPda({
      owner: signer.address,
      mint: mint[0],
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    return {
      kind,
      summary: `Deposit ${input.amount.toString()} lamports and receive hSOL`,
      instructions: [
        buildDeposit({
          depositor: signerInput,
          recipient,
          house: house[0],
          vault: vault[0],
          hsol_mint: mint[0],
          amount: input.amount,
        }),
      ],
    };
  }
  if (kind === "bet") {
    if (!input.amount || input.roundId === undefined)
      throw new Error("Bet amount and round are required");
    const [house, vault, mint, round, bet] = await Promise.all([
      deriveHouseBankroll(),
      deriveHouseBankrollVault(),
      deriveHsolMint(),
      deriveGameRound(input.roundId),
      deriveUserBet(input.roundId, owner),
    ]);
    return {
      kind,
      summary: `Place a ${input.amount.toString()} lamport bet with an on-chain target`,
      instructions: [
        buildPlaceBet({
          player: signerInput,
          house: house[0],
          round: round[0],
          vault: vault[0],
          hsol_mint: mint[0],
          bet: bet[0],
          roundId: input.roundId,
          stakeLamports: input.amount,
          autoCashoutBps: input.autoCashoutBps ?? 10_000,
        }),
      ],
    };
  }
  if (kind === "request_withdraw") {
    if (!input.amount) throw new Error("Withdrawal amount is required");
    const [house, vault, mint, escrow, request] = await Promise.all([
      deriveHouseBankroll(),
      deriveHouseBankrollVault(),
      deriveHsolMint(),
      deriveWithdrawalEscrow(owner),
      deriveWithdrawalRequest(owner),
    ]);
    const [ownerHsol] = await findAssociatedTokenPda({
      owner: signer.address,
      mint: mint[0],
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const [escrowHsol] = await findAssociatedTokenPda({
      owner: escrow[0],
      mint: mint[0],
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    return {
      kind,
      summary: `Request a ${input.amount.toString()} lamport hSOL withdrawal`,
      instructions: [
        buildRequestWithdraw({
          owner: signerInput,
          house: house[0],
          vault: vault[0],
          hsol_mint: mint[0],
          owner_hsol: ownerHsol,
          escrow: escrow[0],
          escrow_hsol: escrowHsol,
          request: request[0],
          amount: input.amount,
        }),
      ],
    };
  }
  const [house, vault, mint, escrow, request] = await Promise.all([
    deriveHouseBankroll(),
    deriveHouseBankrollVault(),
    deriveHsolMint(),
    deriveWithdrawalEscrow(owner),
    deriveWithdrawalRequest(owner),
  ]);
  const [ownerHsol] = await findAssociatedTokenPda({
    owner: signer.address,
    mint: mint[0],
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  const [escrowHsol] = await findAssociatedTokenPda({
    owner: escrow[0],
    mint: mint[0],
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  if (kind === "cancel_withdraw") {
    return {
      kind,
      summary: "Cancel the active withdrawal request",
      instructions: [
        buildCancelWithdraw({
          house: house[0],
          request: request[0],
          owner: signerInput,
          hsol_mint: mint[0],
          escrow_hsol: escrowHsol,
          owner_hsol: ownerHsol,
          escrow: escrow[0],
        }),
      ],
    };
  }
  if (kind === "withdraw") {
    return {
      kind,
      summary: "Withdraw the unlocked hSOL request",
      instructions: [
        buildWithdraw({
          house: house[0],
          request: request[0],
          owner: signerInput,
          hsol_mint: mint[0],
          vault: vault[0],
          escrow: escrow[0],
          escrow_hsol: escrowHsol,
        }),
      ],
    };
  }
  // Every kind is handled above, so this is unreachable for a typed caller. It is
  // here because the previous version let anything unrecognised fall through to
  // the withdraw branch, which means a mistyped or unvalidated action kind built a
  // transaction that moves the player's own hSOL out of the house. Failing loudly
  // is the only safe behaviour for the one case the compiler cannot catch, which
  // is a kind arriving from JSON, a query string or a stale client.
  throw new TransactionActionError(`unknown action ${JSON.stringify(kind)}`, "unknown");
}
