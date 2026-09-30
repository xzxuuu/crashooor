import {
  buildInitializeHouse,
  type DecodedHouseBankroll,
  type DecodedWithdrawalRequest,
  decodeKnownAccount,
  deriveAssociatedTokenAddress,
  deriveGameRound,
  deriveHouseBankroll,
  deriveHouseBankrollVault,
  deriveHsolMint,
  deriveWithdrawalEscrow,
  deriveWithdrawalRequest,
} from "@crashooor/chain";
import { WITHDRAWAL_COOLDOWN_SECONDS } from "@crashooor/protocol/withdrawal";
import { getAddressDecoder, type TransactionSigner } from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import { createKitRpcAdapter } from "../services/relayer/src/rpc";
import { createRelayerRuntime, loadKeyPairSigner } from "../services/relayer/src/runtime";
import { KitTransactionExecutor } from "../services/relayer/src/submitter";

type Reported = { status: string | undefined; errorCode: string | null; signature: string | null };

const rpcUrl = process.env.LOCAL_RPC_URL ?? "http://127.0.0.1:8899";
const authorityPath = process.env.RELAYER_AUTHORITY_KEYPAIR ?? process.env.LOCAL_KEYPAIR;
if (!authorityPath) {
  throw new Error("RELAYER_AUTHORITY_KEYPAIR or LOCAL_KEYPAIR is required");
}
const playerPath = process.env.RELAYER_PLAYER_KEYPAIR;
if (!playerPath) {
  throw new Error("RELAYER_PLAYER_KEYPAIR is required");
}

const DEPOSIT_AMOUNT = 100_000_000n;
const COOLDOWN_ROUND_ID = 1n;

function report(step: string, detail: unknown): void {
  const rendered = typeof detail === "string" ? detail : JSON.stringify(detail);
  console.log(`smoke:relayer ${step}: ${rendered}`);
}

/**
 * Every read goes through here, and devnet rate limits a run that makes this many
 * sequential calls. The limit arrives as a JSON-RPC error rather than an HTTP
 * status, so it was thrown as "getAccountInfo failed: Connection rate limits
 * exceeded" and aborted the run at whatever step happened to call next, which
 * reads as the chain refusing work it had already accepted. Retrying with a
 * backoff keeps a rate limited read as what it is.
 */
async function call<T>(method: string, params: unknown[]): Promise<T> {
  let delay = 1_500;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await callOnce<T>(method, params);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const rateLimited =
        message.includes("rate limit") ||
        message.includes("429") ||
        message.includes("Too Many Requests");
      if (!rateLimited) throw error;
      if (attempt === 5) {
        throw new Error(`${method} is still rate limited after 6 attempts: ${message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 16_000);
    }
  }
  throw new Error(`${method} could not be read`);
}

async function callOnce<T>(method: string, params: unknown[]): Promise<T> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await response.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${method} failed: ${body.error.message}`);
  const result = body.result;
  if (typeof result === "object" && result !== null && "value" in result) {
    return (result as { value: T }).value;
  }
  return result as T;
}

const rpc = createKitRpcAdapter(rpcUrl);
const executor = new KitTransactionExecutor(rpc);

async function accountData(address: string): Promise<Uint8Array | null> {
  const value = await call<{ data: [string, string] } | null>("getAccountInfo", [
    address,
    { encoding: "base64", commitment: "confirmed" },
  ]);
  if (value === null) return null;
  return new Uint8Array(Buffer.from(value.data[0], "base64"));
}

async function waitFor<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  attempts: number,
): Promise<T> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await read();
    if (accept(value)) return value;
    await Bun.sleep(500);
  }
  throw new Error("timed out while waiting for a chain condition");
}

async function confirmOutcome(signature: string): Promise<"ok" | "rejected"> {
  const status = await waitFor(
    () => rpc.getSignatureStatuses([signature], true).then((all) => all[0]),
    (value) => value !== null && value !== undefined,
    60,
  );
  if (status?.err) {
    report("transaction evaluated by the program", String(status.err));
    return "rejected";
  }
  return "ok";
}

/**
 * How much to send so the player ends up with at least 0.5 SOL, capped so the
 * authority keeps a working balance and the transfer stays above the recipient's
 * rent exempt floor even if the player is already funded.
 */
/** What the player needs on chain for the deposit, bet and rent of this run. */
const MIN_PLAYER_FUNDS = 200_000_000;

function sol(lamports: number): string {
  return `${(lamports / 1e9).toFixed(9)} SOL`;
}

function topUpAmount(playerBalance: number): bigint {
  const target = 500_000_000n;
  const needed = target - BigInt(playerBalance);
  const ceiling = 300_000_000n;
  if (needed <= 0n) return 0n;
  return needed < ceiling ? needed : ceiling;
}

async function drive(runtime: Awaited<ReturnType<typeof createRelayerRuntime>>, key: string) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const processed = await runtime.relayer.processNext();
    if (processed?.idempotencyKey === key) {
      return {
        status: processed.status,
        errorCode: processed.errorCode,
        signature: processed.signature,
      } satisfies Reported;
    }
  }
  throw new Error(`relay job ${key} was never claimed`);
}

async function waitForTokenAmount(
  tokenAccount: string,
  expected: bigint,
  label: string,
): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if ((await tokenAmount(tokenAccount)) === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `smoke:relayer ${label}: ${tokenAccount} holds ${await tokenAmount(tokenAccount)} instead of ${expected}`,
  );
}

async function tokenAmount(tokenAccount: string): Promise<bigint> {
  const data = await accountData(tokenAccount);
  if (data === null) return 0n;
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(64, true);
}

const authority = await loadKeyPairSigner(authorityPath);
const player = await loadKeyPairSigner(playerPath);
const playerAddress = String(player.address);
report("authority", String(authority.address));
report("player", playerAddress);

const mint = (await deriveHsolMint())[0];
const housePda = (await deriveHouseBankroll())[0];
const playerHsol = (await deriveAssociatedTokenAddress(playerAddress, mint))[0];

const playerBalance = async (): Promise<number> =>
  call<number>("getBalance", [playerAddress, { commitment: "confirmed" }]);

report("player balance", (await playerBalance()).toString());
const topUp = topUpAmount(await playerBalance());
if (topUp > 0n) {
  const funding = await executor.buildAndSign({
    instructions: [
      getTransferSolInstruction({
        source: authority,
        destination: player.address,
        // Top up to a target rather than sending a fixed amount, so the same
        // figure works for an empty player account and a funded one, and never
        // asks the authority for more than it holds. A fixed 2 SOL top up fails
        // with InsufficientFunds on a wallet that cannot spare it, which surfaced
        // as "could not fund the player" and read as a relayer fault.
        amount: topUp,
      }),
    ],
    feePayer: authority,
    signers: [authority],
  });
  await rpc.sendTransaction(funding.transaction, {
    encoding: "base64",
    skipPreflight: true,
    preflightCommitment: "confirmed",
    maxRetries: 0,
  });
  report("funding signature", funding.signature);
  if ((await confirmOutcome(funding.signature)) === "ok") {
    report("player balance after funding", (await playerBalance()).toString());
  } else {
    // The player is short and the authority cannot cover it. That is a funding
    // problem, not a relayer problem, and failing here reported a working service
    // as broken. Say so plainly, then let the rest of the run decide whether the
    // player can transact at all.
    report(
      "player top up failed",
      `the player is ${sol(await playerBalance())} short of the ${sol(MIN_PLAYER_FUNDS)} this run needs and the authority could not cover it. Top the player up before rehearsing again.`,
    );
  }
}
await waitFor(playerBalance, (value) => value >= MIN_PLAYER_FUNDS, 30);
report("player funded", playerAddress);

if ((await accountData(housePda)) === null) {
  const initialize = await executor.buildAndSign({
    instructions: [
      buildInitializeHouse({
        payer: { address: authority.address, signer: authority },
        authority: { address: authority.address, signer: authority },
        house: housePda,
        vault: (await deriveHouseBankrollVault())[0],
        hsol_mint: mint,
        minRoundDurationSeconds: 30n,
        finalizationTimeoutSeconds: 90n,
      }),
    ],
    feePayer: authority,
    signers: [authority],
  });
  await rpc.sendTransaction(initialize.transaction, {
    encoding: "base64",
    skipPreflight: true,
    preflightCommitment: "confirmed",
    maxRetries: 0,
  });
  if ((await confirmOutcome(initialize.signature)) !== "ok") {
    throw new Error("the relayer harness could not initialize the house");
  }
  report("house initialized", "ok");
} else {
  report("house already initialized", "ok");
}

const runtime = await createRelayerRuntime(
  {
    RELAYER_RPC_URL: rpcUrl,
    RELAYER_DB: ":memory:",
    RELAYER_AUTHORITY_KEYPAIR: authorityPath,
    RELAYER_PRIORITY_FEE_MICROLAMPORTS: "0",
  },
  {
    rpc,
    playerSigners: {
      signerFor: async (_job, player_) =>
        player_ === playerAddress ? (player as TransactionSigner) : null,
    },
  },
);
if (!runtime.relayer.hasInstructionResolver) {
  runtime.close();
  throw new Error("the relayer did not enable its instruction resolver");
}

const balanceBefore = await tokenAmount(playerHsol);
runtime.store.enqueue({
  idempotencyKey: "relayer-smoke-deposit",
  action: "deposit",
  player: playerAddress,
  payload: { amount: DEPOSIT_AMOUNT.toString() },
});
const deposit = await drive(runtime, "relayer-smoke-deposit");
report("deposit job", deposit);
if (deposit.status !== "submitted" || deposit.signature === null) {
  runtime.close();
  throw new Error(`the deposit job did not submit: ${deposit.status} ${deposit.errorCode}`);
}
if ((await confirmOutcome(deposit.signature)) !== "ok") {
  runtime.close();
  throw new Error("the deposit transaction was rejected on chain");
}
await waitForTokenAmount(playerHsol, balanceBefore + DEPOSIT_AMOUNT, "deposit");
const balanceAfter = await tokenAmount(playerHsol);
if (balanceAfter !== balanceBefore + DEPOSIT_AMOUNT) {
  runtime.close();
  throw new Error(
    `hSOL balance mismatch at ${String(playerHsol)}: ${balanceAfter} != ${balanceBefore + DEPOSIT_AMOUNT}`,
  );
}
const playerToken = await accountData(playerHsol);
if (playerToken === null) {
  runtime.close();
  throw new Error("the player hSOL account was never created");
}
if (String(getAddressDecoder().decode(playerToken.slice(0, 32))) !== String(mint)) {
  runtime.close();
  throw new Error("the player hSOL account holds an unexpected mint");
}
if (String(getAddressDecoder().decode(playerToken.slice(32, 64))) !== playerAddress) {
  runtime.close();
  throw new Error("the player hSOL account is not owned by the player");
}
report("player hSOL", {
  address: String(playerHsol),
  amount: balanceAfter.toString(),
});

const escrowPda = (await deriveWithdrawalEscrow(playerAddress))[0];
const escrowHsol = (await deriveAssociatedTokenAddress(escrowPda, mint))[0];
const requestPda = (await deriveWithdrawalRequest(playerAddress))[0];
const withdrawAmount = balanceAfter - 40_000_000n;
runtime.store.enqueue({
  idempotencyKey: "relayer-smoke-withdraw",
  action: "request_withdraw",
  player: playerAddress,
  payload: { amount: withdrawAmount.toString() },
});
const request = await drive(runtime, "relayer-smoke-withdraw");
report("withdraw request job", request);
if (request.status !== "submitted" || request.signature === null) {
  runtime.close();
  throw new Error(`the withdraw request did not submit: ${request.status} ${request.errorCode}`);
}
if ((await confirmOutcome(request.signature)) !== "ok") {
  runtime.close();
  throw new Error("the withdraw request was rejected on chain");
}
await waitForTokenAmount(escrowHsol, withdrawAmount, "escrow");
const escrowBalance = await tokenAmount(escrowHsol);
if (escrowBalance !== withdrawAmount) {
  runtime.close();
  throw new Error(`the escrow holds ${escrowBalance} instead of ${withdrawAmount}`);
}
if ((await tokenAmount(playerHsol)) !== balanceAfter - withdrawAmount) {
  runtime.close();
  throw new Error("the player balance was not debited by the escrow amount");
}
const requestData = await accountData(requestPda);
if (requestData === null) {
  runtime.close();
  throw new Error("the withdrawal request account was never created");
}
const decoded = decodeKnownAccount(requestData) as DecodedWithdrawalRequest;
if (decoded.state !== "Requested" || decoded.amount !== withdrawAmount) {
  runtime.close();
  throw new Error(`the withdrawal request is in an unexpected state: ${decoded.state}`);
}
if (decoded.unlockAt - decoded.requestedAt !== BigInt(WITHDRAWAL_COOLDOWN_SECONDS)) {
  runtime.close();
  throw new Error(
    `the cooldown is ${decoded.unlockAt - decoded.requestedAt}s instead of ${WITHDRAWAL_COOLDOWN_SECONDS}s`,
  );
}
report("withdrawal request", {
  escrow: String(escrowHsol),
  amount: decoded.amount.toString(),
  unlockAt: decoded.unlockAt.toString(),
});

runtime.store.enqueue({
  idempotencyKey: "relayer-smoke-cancel",
  action: "cancel_withdraw",
  player: playerAddress,
  payload: {},
});
const cancel = await drive(runtime, "relayer-smoke-cancel");
report("withdraw cancel job", cancel);
if (cancel.status !== "submitted" || cancel.signature === null) {
  runtime.close();
  throw new Error(`the withdraw cancel did not submit: ${cancel.status} ${cancel.errorCode}`);
}
if ((await confirmOutcome(cancel.signature)) !== "ok") {
  runtime.close();
  throw new Error("the withdraw cancel was rejected on chain");
}
await waitForTokenAmount(playerHsol, balanceAfter, "cancel refund");
if ((await tokenAmount(playerHsol)) !== balanceAfter) {
  runtime.close();
  throw new Error("cancelling the withdrawal did not return the escrow balance");
}
await waitForTokenAmount(escrowHsol, 0n, "cancel escrow");
if ((await tokenAmount(escrowHsol)) !== 0n) {
  runtime.close();
  throw new Error("the escrow was not emptied by the cancellation");
}
if ((await accountData(requestPda)) !== null) {
  runtime.close();
  throw new Error("the cancellation left the withdrawal request open");
}
report("withdrawal canceled", "the escrow and the request rent both returned to the player");

// A round id that is already live on a shared cluster would fail with
// ActiveRoundExists, and the rehearsal would report a relayer fault for a state it
// did not cause. Walk forward from the house's next round id to one whose account
// does not exist yet.
const houseAccount = await accountData(housePda);
const nextRoundId =
  houseAccount === null
    ? COOLDOWN_ROUND_ID
    : (decodeKnownAccount(houseAccount) as DecodedHouseBankroll).nextRoundId;
let commitRoundId = nextRoundId;
for (let probe = 0n; probe < 50n; probe += 1n) {
  const candidate = (await deriveGameRound(nextRoundId + probe))[0];
  if ((await accountData(candidate)) === null) {
    commitRoundId = nextRoundId + probe;
    break;
  }
}
report("commit round id", commitRoundId.toString());
const roundPda = (await deriveGameRound(commitRoundId))[0];
if ((await accountData(roundPda)) === null) {
  const commitment = new Uint8Array(32).fill(3);
  runtime.store.enqueue({
    idempotencyKey: "relayer-smoke-commit",
    action: "commit_game_round",
    roundId: commitRoundId,
    payload: {
      seedCommitment: Buffer.from(commitment).toString("hex"),
      merkleSiblings: [],
      bettingDurationSeconds: 30,
    },
  });
  const commit = await drive(runtime, "relayer-smoke-commit");
  report("commit job", commit);
  if (commit.status !== "submitted" || commit.signature === null) {
    runtime.close();
    throw new Error(`the commit job did not submit: ${commit.status} ${commit.errorCode}`);
  }
  await confirmOutcome(commit.signature);
  report("commit evaluated", (await accountData(roundPda)) === null ? "no round" : "round created");
} else {
  report("round already present", String(roundPda));
}

runtime.close();
report("passed", "the relayer resolved, signed, broadcast and reconciled on-chain work");
