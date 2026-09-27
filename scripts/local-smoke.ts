import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  buildCancelWithdraw,
  buildCloseBetting,
  buildCommitGameRound,
  buildDeposit,
  buildExpireRound,
  buildFinalizeRound,
  buildInitializeHouse,
  buildInitializeSeedBatch,
  buildPlaceBet,
  buildRefundExpiredRound,
  buildRequestWithdraw,
  buildSettleCashout,
  buildSweepHouse,
  buildWithdraw,
  type DecodedGameRound,
  type DecodedHouseBankroll,
  type DecodedUserBet,
  type DecodedWithdrawalRequest,
  decodeAccount,
  deriveGameRound,
  deriveHouseBankroll,
  deriveHouseBankrollVault,
  deriveHsolMint,
  deriveUserBet,
  deriveWithdrawalEscrow,
  deriveWithdrawalRequest,
  errorCode,
  errorCodes,
  PROGRAM_ADDRESS,
} from "@crashooor/chain";
import {
  buildMerkleLevelsFromCommitments,
  merkleRootFromLevels,
  OUTCOME_DOMAIN,
  padProof,
  proofFromLevels,
  seedCommitment,
} from "@crashooor/protocol";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  fetchEncodedAccount,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  type Instruction,
  type KeyPairSigner,
  pipe,
  type Signature,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionWithSigners,
} from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenInstruction,
  getTransferInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";

const rpcUrl = process.env.LOCAL_RPC_URL ?? "http://127.0.0.1:8899";
const parsedRpcUrl = new URL(rpcUrl);
if (!["127.0.0.1", "localhost", "::1"].includes(parsedRpcUrl.hostname)) {
  throw new Error("LOCAL_RPC_URL must point at a local validator");
}
const keypairPath = process.env.LOCAL_KEYPAIR;
if (!keypairPath) throw new Error("LOCAL_KEYPAIR is required");
const keypair = JSON.parse(await readFile(keypairPath, "utf8")) as number[];
const signer = await createKeyPairSignerFromBytes(new Uint8Array(keypair));
const authority = { address: signer.address, signer };
const rpc = createSolanaRpc(rpcUrl as `http://${string}`);

const TIMING_ERROR_CODES = errorCodes([
  "BettingClosed",
  "BettingStillOpen",
  "FinalizationTooEarly",
  "RoundNotFinalized",
]);

async function waitForProgram(): Promise<void> {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    try {
      const info = await rpc.getAccountInfo(PROGRAM_ADDRESS).send();
      if (info.value?.executable === true) return;
    } catch {
      await Bun.sleep(500);
      continue;
    }
    await Bun.sleep(500);
  }
  throw new Error(`Program ${PROGRAM_ADDRESS} was not executable on the target cluster`);
}

await waitForProgram();

type PreparedTransaction = {
  message: ReturnType<typeof compileTransaction>;
  signed: Awaited<ReturnType<typeof signTransactionWithSigners>>;
  signature: Signature;
};

async function prepare(
  instructions: Instruction[],
  extraSigners: KeyPairSigner[] = [],
): Promise<PreparedTransaction> {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "finalized" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (value) => setTransactionMessageFeePayerSigner(signer, value),
    (value) => setTransactionMessageLifetimeUsingBlockhash(blockhash, value),
    (value) => appendTransactionMessageInstructions(instructions, value),
  );
  const compiled = compileTransaction(message);
  const signers = extraSigners.length > 0 ? [signer, ...extraSigners] : [signer];
  const signed = await signTransactionWithSigners(signers, compiled);
  return { message: compiled, signed, signature: getSignatureFromTransaction(signed) };
}

async function simulate(
  prepared: PreparedTransaction,
): Promise<{ err: string | null; logs: string[] }> {
  const simulation = await rpc
    .simulateTransaction(getBase64EncodedWireTransaction(prepared.message), {
      commitment: "confirmed",
      encoding: "base64",
      replaceRecentBlockhash: true,
      sigVerify: false,
    })
    .send();
  return {
    err: simulation.value.err === null ? null : flattenError(simulation.value.err),
    logs: simulation.value.logs ?? [],
  };
}

function flattenError(err: unknown): string {
  return Bun.inspect(err, { depth: 8 });
}

function isTimingError(err: string | null): boolean {
  if (err === null) return false;
  return [...TIMING_ERROR_CODES].some((code) => err.includes(String(code)));
}

async function broadcast(prepared: PreparedTransaction, label: string): Promise<string> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "sendTransaction",
      params: [
        getBase64EncodedWireTransaction(prepared.signed),
        { encoding: "base64", skipPreflight: true },
      ],
    }),
  });
  const body = (await response.json()) as { error?: { message: string } };
  if (body.error) {
    throw new Error(`${label} was rejected: ${body.error.message}`);
  }
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const status = (
      await rpc
        .getSignatureStatuses([prepared.signature], { searchTransactionHistory: true })
        .send()
    ).value[0];
    if (status?.err) {
      const logs = await fetchLogs(prepared.signature);
      throw new Error(`Transaction failed: ${Bun.inspect(status.err)}\n${logs}`);
    }
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
      return prepared.signature;
    }
    await Bun.sleep(250);
  }
  throw new Error(`${label} transaction ${prepared.signature} did not confirm`);
}

async function send(
  instructions: Instruction[],
  label: string,
  extraSigners: KeyPairSigner[] = [],
): Promise<string> {
  console.log(`sending ${label}`);
  const prepared = await prepare(instructions, extraSigners);
  const simulation = await simulate(prepared);
  if (simulation.err !== null) {
    throw new Error(
      `${label} simulation failed: ${simulation.err}\n${Bun.inspect(simulation.logs)}`,
    );
  }
  return broadcast(prepared, label);
}

async function expectRejection(
  instructions: Instruction[],
  errorName: string,
  label: string,
): Promise<void> {
  const prepared = await prepare(instructions);
  const simulation = await simulate(prepared);
  const expected = String(errorCode(errorName));
  if (simulation.err === null || !simulation.err.includes(expected)) {
    throw new Error(
      `${label} was expected to fail with ${errorName} (${expected}) but got ${simulation.err}`,
    );
  }
  console.log(`verified ${label} is rejected with ${errorName}`);
}

async function sendWhenReady(instructions: Instruction[], label: string): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    console.log(`sending ${label}${attempt === 0 ? "" : ` (attempt ${attempt + 1})`}`);
    const prepared = await prepare(instructions);
    const simulation = await simulate(prepared);
    if (simulation.err === null) {
      return broadcast(prepared, label);
    }
    if (!isTimingError(simulation.err) || attempt >= 240) {
      throw new Error(
        `${label} simulation failed: ${simulation.err}\n${Bun.inspect(simulation.logs)}`,
      );
    }
    await Bun.sleep(500);
  }
}

async function fetchLogs(signature: string): Promise<string> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getTransaction",
      params: [signature, { encoding: "json", maxSupportedTransactionVersion: 0 }],
    }),
  });
  const body = (await response.json()) as {
    result?: { meta?: { logMessages?: string[]; err?: unknown } } | null;
  };
  return Bun.inspect(body.result?.meta?.logMessages ?? body.result?.meta?.err ?? "no logs");
}

async function readUntil<T>(
  pda: string,
  decoder: (data: Uint8Array) => T,
  predicate: (value: T) => boolean,
  label: string,
): Promise<T> {
  let latest: T | undefined;
  for (let attempt = 0; attempt < 240; attempt += 1) {
    latest = await readDecoded(pda, decoder);
    if (predicate(latest)) return latest;
    await Bun.sleep(250);
  }
  throw new Error(`${label} was not observed: ${Bun.inspect(latest)}`);
}

function crashBps(seed: Uint8Array, roundId: bigint): number {
  const message = new Uint8Array(OUTCOME_DOMAIN.length + 8);
  message.set(OUTCOME_DOMAIN, 0);
  let remaining = roundId;
  for (let index = 0; index < 8; index += 1) {
    message[OUTCOME_DOMAIN.length + index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  const digest = createHmac("sha256", seed).update(message).digest();
  let prefix = 0n;
  for (const byte of digest.subarray(0, 8)) prefix = (prefix << 8n) | BigInt(byte);
  const outcomeU = prefix >> 11n;
  const q = 1n << 53n;
  const threshold = (q * 150n) / 10_000n;
  if (outcomeU < threshold) return 10_000;
  const nonInstant = q - threshold;
  const denominator = outcomeU - threshold + 1n;
  const bps = (10_000n * nonInstant) / denominator;
  return Number(bps > 1_000_000n ? 1_000_000n : bps);
}

function seedInBpsRange(roundId: bigint, minBps: number, maxBps: number): Uint8Array {
  for (let counter = 0; counter < 1_000_000; counter += 1) {
    const seed = new Uint8Array(32);
    seed[28] = Math.floor(counter / 16_777_216);
    seed[29] = Math.floor(counter / 65_536) & 0xff;
    seed[30] = Math.floor(counter / 256) & 0xff;
    seed[31] = counter & 0xff;
    const bps = crashBps(seed, roundId);
    if (bps >= minBps && bps < maxBps) return seed;
  }
  throw new Error(`Unable to derive a seed with crash bps in [${minBps}, ${maxBps})`);
}

function winningSeed(roundId: bigint): Uint8Array {
  return seedInBpsRange(roundId, 20_000, 1_000_000);
}

async function readDecoded<T>(pda: string, decoder: (data: Uint8Array) => T): Promise<T> {
  const account = await fetchEncodedAccount(rpc, address(pda), {
    commitment: "confirmed",
  });
  if (!account.exists) throw new Error(`Account ${pda} was not found`);
  return decoder(account.data);
}

const housePda = await deriveHouseBankroll();
const vaultPda = await deriveHouseBankrollVault();
const mintPda = await deriveHsolMint();
const roundPda = await deriveGameRound(0n);
const betPda = await deriveUserBet(0n, String(signer.address));
const escrowPda = await deriveWithdrawalEscrow(String(signer.address));
const requestPda = await deriveWithdrawalRequest(String(signer.address));
const [ownerHsol] = await findAssociatedTokenPda({
  owner: signer.address,
  mint: mintPda[0],
  tokenProgram: TOKEN_PROGRAM_ADDRESS,
});
const [escrowHsol] = await findAssociatedTokenPda({
  owner: escrowPda[0],
  mint: mintPda[0],
  tokenProgram: TOKEN_PROGRAM_ADDRESS,
});

await send(
  [
    buildInitializeHouse({
      payer: authority,
      authority,
      house: housePda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      minRoundDurationSeconds: 1n,
      finalizationTimeoutSeconds: 5n,
    }),
  ],
  "initialize-house",
);
await readUntil(
  housePda[0],
  (data) => decodeAccount("HouseBankroll", data) as DecodedHouseBankroll,
  (value) => value.authority === String(signer.address),
  "initialized house",
);
await send(
  [
    getTransferSolInstruction({
      source: signer,
      destination: vaultPda[0],
      amount: 1_000_000_000n,
    }),
  ],
  "fund-house",
);

const depositLamports = 10_000_000_000n;
await send(
  [
    buildDeposit({
      depositor: authority,
      recipient: ownerHsol,
      house: housePda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      amount: depositLamports,
    }),
  ],
  "deposit",
);
const seed = winningSeed(0n);
const commitment = createHash("sha256").update(seed).digest();
const leaf = createHash("sha256")
  .update(Buffer.concat([Buffer.from([0]), commitment]))
  .digest();
await send(
  [
    buildInitializeSeedBatch({
      house: housePda[0],
      authority,
      root: new Uint8Array(leaf),
      startIndex: 0n,
      leafCount: 1n,
      depth: 0,
    }),
  ],
  "initialize-seed-batch",
);
await send(
  [
    buildCommitGameRound({
      payer: authority,
      authority,
      house: housePda[0],
      vault: vaultPda[0],
      round: roundPda[0],
      roundId: 0n,
      seedCommitment: new Uint8Array(commitment),
      merkleSiblings: Array.from({ length: 24 }, () => new Uint8Array(32)),
      bettingDurationSeconds: 5n,
    }),
  ],
  "commit-round",
);

const stakeLamports = 10_000_000n;
const targetBps = 20_000;
await send(
  [
    buildPlaceBet({
      player: authority,
      house: housePda[0],
      round: roundPda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      bet: betPda[0],
      roundId: 0n,
      stakeLamports,
      autoCashoutBps: targetBps,
    }),
  ],
  "place-bet",
);
await expectRejection(
  [
    buildSweepHouse({
      authority,
      beneficiary: authority,
      house: housePda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
    }),
  ],
  "ActiveRoundExists",
  "house sweep during an active round",
);
await expectRejection(
  [
    buildFinalizeRound({
      house: housePda[0],
      authority,
      round: roundPda[0],
      roundId: 0n,
      seed: new Uint8Array(32).fill(3),
    }),
  ],
  "BettingStillOpen",
  "finalization before betting closes",
);
await sendWhenReady([buildCloseBetting({ round: roundPda[0], roundId: 0n })], "close-betting");
await expectRejection(
  [
    buildPlaceBet({
      player: authority,
      house: housePda[0],
      round: roundPda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      bet: betPda[0],
      roundId: 0n,
      stakeLamports,
      autoCashoutBps: targetBps,
    }),
  ],
  "BettingClosed",
  "bet placement after the betting window closed",
);
await expectRejection(
  [
    buildFinalizeRound({
      house: housePda[0],
      authority,
      round: roundPda[0],
      roundId: 0n,
      seed: new Uint8Array(32).fill(3),
    }),
  ],
  "SeedCommitmentMismatch",
  "finalization with a seed outside the committed commitment",
);
await sendWhenReady(
  [
    buildFinalizeRound({
      house: housePda[0],
      authority,
      round: roundPda[0],
      roundId: 0n,
      seed: new Uint8Array(seed),
    }),
  ],
  "finalize-round",
);
await send(
  [
    buildSettleCashout({
      house: housePda[0],
      round: roundPda[0],
      bet: betPda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      player: signer.address,
      roundId: 0n,
    }),
  ],
  "settle-cashout",
);

const expectedPayout = (stakeLamports * BigInt(targetBps)) / 10_000n;
const bet = (await readUntil(
  betPda[0],
  (data) => decodeAccount("UserBet", data) as DecodedUserBet,
  (value) => value.status === "Paid" && value.maxPayoutLamports === expectedPayout,
  "paid winning bet",
)) as DecodedUserBet;
await readUntil(
  roundPda[0],
  (data) => decodeAccount("GameRound", data) as DecodedGameRound,
  (value) => value.state === "Completed" && value.actualPayout === expectedPayout,
  "completed round",
);

const escrowDonationLamports = 1_000_000n;
const escrowHsolDonation = 7_000_000n;
await send(
  [
    getCreateAssociatedTokenInstruction({
      payer: signer,
      ata: escrowHsol,
      owner: escrowPda[0],
      mint: mintPda[0],
    }),
  ],
  "create-escrow-token-account",
);
const ownerHsolBeforeDust = BigInt(
  (await rpc.getTokenAccountBalance(address(ownerHsol)).send()).value.amount,
);
await send(
  [
    getTransferSolInstruction({
      source: signer,
      destination: escrowPda[0],
      amount: escrowDonationLamports,
    }),
  ],
  "donate-native-escrow-dust",
);
await send(
  [
    getTransferInstruction({
      source: ownerHsol,
      destination: escrowHsol,
      authority: signer,
      amount: escrowHsolDonation,
    }),
  ],
  "donate-escrow-token-dust",
);

const withdrawAmount = 1_000_000n;
await send(
  [
    buildRequestWithdraw({
      owner: authority,
      house: housePda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      owner_hsol: ownerHsol,
      escrow: escrowPda[0],
      escrow_hsol: escrowHsol,
      request: requestPda[0],
      amount: withdrawAmount,
    }),
  ],
  "request-withdraw",
);
const ownerHsolBalanceAfter = BigInt(
  (await rpc.getTokenAccountBalance(address(ownerHsol)).send()).value.amount,
);
const expectedOwnerBalance = ownerHsolBeforeDust - withdrawAmount;
if (ownerHsolBalanceAfter !== expectedOwnerBalance) {
  throw new Error(
    `escrow token dust was not returned to the owner: expected ${String(expectedOwnerBalance)} got ${String(ownerHsolBalanceAfter)}`,
  );
}
await expectRejection(
  [
    buildWithdraw({
      owner: authority,
      house: housePda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      escrow: escrowPda[0],
      escrow_hsol: escrowHsol,
      request: requestPda[0],
    }),
  ],
  "CooldownNotElapsed",
  "withdrawal inside the 24 hour cooldown",
);
await readUntil(
  requestPda[0],
  (data) => decodeAccount("WithdrawalRequest", data) as DecodedWithdrawalRequest,
  (value) => BigInt(value.unlockAt) - BigInt(value.requestedAt) === 86_400n,
  "withdrawal request with a 24 hour cooldown",
);
await send(
  [
    buildCancelWithdraw({
      house: housePda[0],
      request: requestPda[0],
      owner: authority,
      hsol_mint: mintPda[0],
      escrow_hsol: escrowHsol,
      owner_hsol: ownerHsol,
      escrow: escrowPda[0],
    }),
  ],
  "cancel-withdraw",
);
const escrowNativeAfterCancel = (await rpc.getBalance(address(escrowPda[0])).send()).value;
if (escrowNativeAfterCancel !== 0n) {
  throw new Error(
    `native escrow dust was not returned to the owner: escrow still holds ${String(escrowNativeAfterCancel)} lamports`,
  );
}
console.log(`returned ${String(escrowDonationLamports)} lamports of native escrow dust`);

const roundOneId = 1n;
const roundOnePda = await deriveGameRound(roundOneId);
const betOnePda = await deriveUserBet(roundOneId, String(signer.address));
const roundOneSeed = new Uint8Array(32).fill(7);
const roundOneCommitment = createHash("sha256").update(roundOneSeed).digest();
const roundOneLeaf = createHash("sha256")
  .update(Buffer.concat([Buffer.from([0]), roundOneCommitment]))
  .digest();
await send(
  [
    buildInitializeSeedBatch({
      house: housePda[0],
      authority,
      root: new Uint8Array(roundOneLeaf),
      startIndex: roundOneId,
      leafCount: 1n,
      depth: 0,
    }),
  ],
  "initialize-seed-batch-1",
);
await send(
  [
    buildCommitGameRound({
      payer: authority,
      authority,
      house: housePda[0],
      vault: vaultPda[0],
      round: roundOnePda[0],
      roundId: roundOneId,
      seedCommitment: new Uint8Array(roundOneCommitment),
      merkleSiblings: Array.from({ length: 24 }, () => new Uint8Array(32)),
      bettingDurationSeconds: 5n,
    }),
  ],
  "commit-round-1",
);
await send(
  [
    buildPlaceBet({
      player: authority,
      house: housePda[0],
      round: roundOnePda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      bet: betOnePda[0],
      roundId: roundOneId,
      stakeLamports,
      autoCashoutBps: targetBps,
    }),
  ],
  "place-bet-1",
);
await sendWhenReady(
  [buildCloseBetting({ round: roundOnePda[0], roundId: roundOneId })],
  "close-betting-1",
);
await sendWhenReady(
  [buildExpireRound({ house: housePda[0], round: roundOnePda[0], roundId: roundOneId })],
  "expire-round-1",
);
await readUntil(
  roundOnePda[0],
  (data) => decodeAccount("GameRound", data) as DecodedGameRound,
  (value) => value.state === "Expired" && value.refundedBets === 0n,
  "expired round",
);
await send(
  [
    buildRefundExpiredRound({
      house: housePda[0],
      round: roundOnePda[0],
      bet: betOnePda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      player: signer.address,
      roundId: roundOneId,
    }),
  ],
  "refund-expired-round-1",
);
const refundedBet = (await readUntil(
  betOnePda[0],
  (data) => decodeAccount("UserBet", data) as DecodedUserBet,
  (value) => value.status === "Refunded",
  "refunded bet",
)) as DecodedUserBet;
await readUntil(
  roundOnePda[0],
  (data) => decodeAccount("GameRound", data) as DecodedGameRound,
  (value) => value.refundedBets === 1n && value.reservedPayout === 0n,
  "refunded round",
);

await readUntil(
  housePda[0],
  (data) => decodeAccount("HouseBankroll", data) as DecodedHouseBankroll,
  (value) => value.reservedPayout === 0n && value.lockedSol === 0n && !value.hasActiveRound,
  "house without liabilities",
);
const vaultBeforeSweep = (await rpc.getBalance(address(vaultPda[0])).send()).value;
await send(
  [
    buildSweepHouse({
      authority,
      beneficiary: authority,
      house: housePda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
    }),
  ],
  "sweep-house",
);
let sweptVaultLamports = vaultBeforeSweep;
for (let attempt = 0; attempt < 240; attempt += 1) {
  sweptVaultLamports = (await rpc.getBalance(address(vaultPda[0])).send()).value;
  if (sweptVaultLamports < vaultBeforeSweep) break;
  await Bun.sleep(250);
}
const released = vaultBeforeSweep - sweptVaultLamports;
if (released < 900_000_000n) {
  throw new Error(`House sweep released only ${String(released)} lamports of surplus`);
}
if (sweptVaultLamports > 10_000_000_000n + 1_000_000n) {
  throw new Error(`House sweep left ${String(sweptVaultLamports)} lamports in the vault`);
}
async function commitRoundWithoutBets(roundId: bigint, label: string): Promise<void> {
  const roundPdaAddress = (await deriveGameRound(roundId))[0];
  const seedForRound = new Uint8Array(32).fill(Number(roundId) + 11);
  const commitmentForRound = createHash("sha256").update(seedForRound).digest();
  const leafForRound = createHash("sha256")
    .update(Buffer.concat([Buffer.from([0]), commitmentForRound]))
    .digest();
  await send(
    [
      buildInitializeSeedBatch({
        house: housePda[0],
        authority,
        root: new Uint8Array(leafForRound),
        startIndex: roundId,
        leafCount: 1n,
        depth: 0,
      }),
    ],
    `initialize-seed-batch-${label}`,
  );
  await send(
    [
      buildCommitGameRound({
        payer: authority,
        authority,
        house: housePda[0],
        vault: vaultPda[0],
        round: roundPdaAddress,
        roundId,
        seedCommitment: new Uint8Array(commitmentForRound),
        merkleSiblings: Array.from({ length: 24 }, () => new Uint8Array(32)),
        bettingDurationSeconds: 5n,
      }),
    ],
    `commit-round-${label}`,
  );
  await sendWhenReady(
    [buildCloseBetting({ round: roundPdaAddress, roundId })],
    `close-betting-${label}`,
  );
  await sendWhenReady(
    [
      buildFinalizeRound({
        house: housePda[0],
        authority,
        round: roundPdaAddress,
        roundId,
        seed: seedForRound,
      }),
    ],
    `finalize-round-${label}`,
  );
  return readUntil(
    roundPdaAddress,
    (data) => decodeAccount("GameRound", data) as DecodedGameRound,
    (value) => value.state === "Completed",
    `round ${roundId.toString()} completed without any bet`,
  ).then(() => undefined);
}

const zeroBetRoundId = 2n;
await commitRoundWithoutBets(zeroBetRoundId, "2");
await readUntil(
  housePda[0],
  (data) => decodeAccount("HouseBankroll", data) as DecodedHouseBankroll,
  (value) => !value.hasActiveRound && value.nextRoundId === zeroBetRoundId + 1n,
  "house released after a round finalized with no bets",
);
const followUpRoundId = zeroBetRoundId + 1n;
const followUpRoundPda = await deriveGameRound(followUpRoundId);
const followUpSeed = new Uint8Array(32).fill(23);
const followUpCommitment = createHash("sha256").update(followUpSeed).digest();
const followUpLeaf = createHash("sha256")
  .update(Buffer.concat([Buffer.from([0]), followUpCommitment]))
  .digest();
await send(
  [
    buildInitializeSeedBatch({
      house: housePda[0],
      authority,
      root: new Uint8Array(followUpLeaf),
      startIndex: followUpRoundId,
      leafCount: 1n,
      depth: 0,
    }),
  ],
  "initialize-seed-batch-3",
);
await send(
  [
    buildCommitGameRound({
      payer: authority,
      authority,
      house: housePda[0],
      vault: vaultPda[0],
      round: followUpRoundPda[0],
      roundId: followUpRoundId,
      seedCommitment: new Uint8Array(followUpCommitment),
      merkleSiblings: Array.from({ length: 24 }, () => new Uint8Array(32)),
      bettingDurationSeconds: 5n,
    }),
  ],
  "commit-round-3",
);
await readUntil(
  followUpRoundPda[0],
  (data) => decodeAccount("GameRound", data) as DecodedGameRound,
  (value) => value.state === "Betting",
  "round 3 betting after a zero bet round",
);
await sendWhenReady(
  [buildExpireRound({ house: housePda[0], round: followUpRoundPda[0], roundId: followUpRoundId })],
  "expire-round-3",
);

const secondPlayer = await generateKeyPairSigner();
await send(
  [
    getTransferSolInstruction({
      source: signer,
      destination: secondPlayer.address,
      amount: 200_000_000_000n,
    }),
  ],
  "fund-second-player",
);

await send(
  [
    getTransferSolInstruction({
      source: signer,
      destination: vaultPda[0],
      amount: 2_000_000_000n,
    }),
  ],
  "fund-house-for-two-bet-round",
);

const twoBetRoundId = 4n;
const twoBetSeed = seedInBpsRange(twoBetRoundId, 20_000, 100_000);
const twoBetCrashBps = crashBps(twoBetSeed, twoBetRoundId);
const twoBetCommitment = createHash("sha256").update(twoBetSeed).digest();
const twoBetLeaf = createHash("sha256")
  .update(Buffer.concat([Buffer.from([0]), twoBetCommitment]))
  .digest();
const twoBetRoundPda = await deriveGameRound(twoBetRoundId);
const winnerBetPda = await deriveUserBet(twoBetRoundId, String(signer.address));
const loserBetPda = await deriveUserBet(twoBetRoundId, String(secondPlayer.address));
const winnerStake = 10_000_000n;
const loserStake = 1_000_000n;
const winnerTargetBps = 20_000;
const loserTargetBps = 200_000;

await send(
  [
    buildInitializeSeedBatch({
      house: housePda[0],
      authority,
      root: new Uint8Array(twoBetLeaf),
      startIndex: twoBetRoundId,
      leafCount: 1n,
      depth: 0,
    }),
  ],
  "initialize-seed-batch-4",
);
await send(
  [
    buildCommitGameRound({
      payer: authority,
      authority,
      house: housePda[0],
      vault: vaultPda[0],
      round: twoBetRoundPda[0],
      roundId: twoBetRoundId,
      seedCommitment: new Uint8Array(twoBetCommitment),
      merkleSiblings: Array.from({ length: 24 }, () => new Uint8Array(32)),
      bettingDurationSeconds: 5n,
    }),
  ],
  "commit-round-4",
);
await send(
  [
    buildPlaceBet({
      player: authority,
      house: housePda[0],
      round: twoBetRoundPda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      bet: winnerBetPda[0],
      roundId: twoBetRoundId,
      stakeLamports: winnerStake,
      autoCashoutBps: winnerTargetBps,
    }),
  ],
  "place-bet-4-winner",
);
await send(
  [
    buildPlaceBet({
      player: { address: secondPlayer.address, signer: secondPlayer },
      house: housePda[0],
      round: twoBetRoundPda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      bet: loserBetPda[0],
      roundId: twoBetRoundId,
      stakeLamports: loserStake,
      autoCashoutBps: loserTargetBps,
    }),
  ],
  "place-bet-4-loser",
  [secondPlayer],
);
await sendWhenReady(
  [buildCloseBetting({ round: twoBetRoundPda[0], roundId: twoBetRoundId })],
  "close-betting-4",
);
await sendWhenReady(
  [
    buildFinalizeRound({
      house: housePda[0],
      authority,
      round: twoBetRoundPda[0],
      roundId: twoBetRoundId,
      seed: twoBetSeed,
    }),
  ],
  "finalize-round-4",
);
await send(
  [
    buildSettleCashout({
      house: housePda[0],
      round: twoBetRoundPda[0],
      bet: winnerBetPda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      player: signer.address,
      roundId: twoBetRoundId,
    }),
  ],
  "settle-winner-4",
);
const winnerBet = (await readUntil(
  winnerBetPda[0],
  (data) => decodeAccount("UserBet", data) as DecodedUserBet,
  (value) => value.status === "Paid",
  "paid winning bet in a two bet round",
)) as DecodedUserBet;
const midRound = await readUntil(
  twoBetRoundPda[0],
  (data) => decodeAccount("GameRound", data) as DecodedGameRound,
  (value) => value.settledBets === 1n,
  "first settlement recorded",
);
if (midRound.state === "Completed") {
  throw new Error("round completed while a bet was still unsettled");
}
await send(
  [
    buildSettleCashout({
      house: housePda[0],
      round: twoBetRoundPda[0],
      bet: loserBetPda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      player: secondPlayer.address,
      roundId: twoBetRoundId,
    }),
  ],
  "settle-loser-4",
);
const loserBet = (await readUntil(
  loserBetPda[0],
  (data) => decodeAccount("UserBet", data) as DecodedUserBet,
  (value) => value.status === "Lost",
  "lost bet settled in a two bet round",
)) as DecodedUserBet;
const twoBetRound = await readUntil(
  twoBetRoundPda[0],
  (data) => decodeAccount("GameRound", data) as DecodedGameRound,
  (value) => value.state === "Completed",
  "two bet round completed",
);
const expectedTwoBetPayout = (winnerStake * BigInt(winnerTargetBps)) / 10_000n;
if (
  winnerBet.maxPayoutLamports !== expectedTwoBetPayout ||
  twoBetRound.actualPayout !== expectedTwoBetPayout ||
  twoBetRound.settledBets !== 2n
) {
  throw new Error(
    `two bet round accounting is wrong: payout=${String(twoBetRound.actualPayout)} settled=${String(twoBetRound.settledBets)}`,
  );
}
if (loserBet.maxPayoutLamports !== (loserStake * BigInt(loserTargetBps)) / 10_000n) {
  throw new Error("losing bet did not reserve the requested payout");
}
await readUntil(
  housePda[0],
  (data) => decodeAccount("HouseBankroll", data) as DecodedHouseBankroll,
  (value) => value.reservedPayout === 0n && value.lockedSol === 0n && !value.hasActiveRound,
  "house cleared after a two bet round",
);
console.log(
  `settled a two bet round at ${String(twoBetCrashBps)} bps paying ${String(twoBetRound.actualPayout)} lamports`,
);

const merkleRoundId = 5n;
const merkleFillerSeed = new Uint8Array(32).fill(31);
const merkleSeed = seedInBpsRange(merkleRoundId, 20_000, 100_000);
const merkleLevels = buildMerkleLevelsFromCommitments([
  seedCommitment(merkleSeed),
  seedCommitment(merkleFillerSeed),
]);
const merkleRoot = merkleRootFromLevels(merkleLevels);
const merkleSiblingLeft = proofFromLevels(merkleLevels, 0, 1)[0];
const merkleSiblingRight = proofFromLevels(merkleLevels, 1, 1)[0];
const merkleRoundPda = await deriveGameRound(merkleRoundId);
const merkleBetPda = await deriveUserBet(merkleRoundId, String(signer.address));
const merkleProof = padProof([merkleSiblingLeft]);

await send(
  [
    buildInitializeSeedBatch({
      house: housePda[0],
      authority,
      root: new Uint8Array(merkleRoot),
      startIndex: merkleRoundId,
      leafCount: 2n,
      depth: 1,
    }),
  ],
  "initialize-seed-batch-5",
);
await expectRejection(
  [
    buildCommitGameRound({
      payer: authority,
      authority,
      house: housePda[0],
      vault: vaultPda[0],
      round: merkleRoundPda[0],
      roundId: merkleRoundId,
      seedCommitment: new Uint8Array(seedCommitment(merkleSeed)),
      merkleSiblings: padProof([new Uint8Array(32).fill(9)]),
      bettingDurationSeconds: 5n,
    }),
  ],
  "MerkleProofMismatch",
  "commit with a merkle sibling outside the committed tree",
);
await send(
  [
    buildCommitGameRound({
      payer: authority,
      authority,
      house: housePda[0],
      vault: vaultPda[0],
      round: merkleRoundPda[0],
      roundId: merkleRoundId,
      seedCommitment: new Uint8Array(seedCommitment(merkleSeed)),
      merkleSiblings: merkleProof,
      bettingDurationSeconds: 5n,
    }),
  ],
  "commit-round-5",
);
const merkleFillerCommitment = seedCommitment(merkleFillerSeed);
await readUntil(
  merkleRoundPda[0],
  (data) => decodeAccount("GameRound", data) as DecodedGameRound,
  (value) => value.merkleDepth === 1 && value.merkleLeafIndex === 0n && value.state === "Betting",
  "round committed through a real merkle sibling",
);
await send(
  [
    buildPlaceBet({
      player: authority,
      house: housePda[0],
      round: merkleRoundPda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      bet: merkleBetPda[0],
      roundId: merkleRoundId,
      stakeLamports: 10_000_000n,
      autoCashoutBps: 20_000,
    }),
  ],
  "place-bet-5",
);
await sendWhenReady(
  [buildCloseBetting({ round: merkleRoundPda[0], roundId: merkleRoundId })],
  "close-betting-5",
);
await sendWhenReady(
  [
    buildFinalizeRound({
      house: housePda[0],
      authority,
      round: merkleRoundPda[0],
      roundId: merkleRoundId,
      seed: merkleSeed,
    }),
  ],
  "finalize-round-5",
);
await send(
  [
    buildSettleCashout({
      house: housePda[0],
      round: merkleRoundPda[0],
      bet: merkleBetPda[0],
      vault: vaultPda[0],
      hsol_mint: mintPda[0],
      player: signer.address,
      roundId: merkleRoundId,
    }),
  ],
  "settle-5",
);
const merkleRound = await readUntil(
  merkleRoundPda[0],
  (data) => decodeAccount("GameRound", data) as DecodedGameRound,
  (value) => value.state === "Completed",
  "round settled through a real merkle sibling",
);
if (merkleRound.actualPayout !== 20_000_000n) {
  throw new Error(`merkle round paid ${String(merkleRound.actualPayout)} lamports`);
}

const merkleRightRoundId = merkleRoundId + 1n;
const merkleRightRoundPda = await deriveGameRound(merkleRightRoundId);
await send(
  [
    buildCommitGameRound({
      payer: authority,
      authority,
      house: housePda[0],
      vault: vaultPda[0],
      round: merkleRightRoundPda[0],
      roundId: merkleRightRoundId,
      seedCommitment: new Uint8Array(merkleFillerCommitment),
      merkleSiblings: padProof([merkleSiblingRight]),
      bettingDurationSeconds: 5n,
    }),
  ],
  "commit-round-6",
);
const merkleRightRound = await readUntil(
  merkleRightRoundPda[0],
  (data) => decodeAccount("GameRound", data) as DecodedGameRound,
  (value) => value.state === "Betting" && value.merkleLeafIndex === 1n,
  "right branch of the merkle batch committed",
);
await sendWhenReady(
  [
    buildExpireRound({
      house: housePda[0],
      round: merkleRightRoundPda[0],
      roundId: merkleRightRoundId,
    }),
  ],
  "expire-round-6",
);
await readUntil(
  housePda[0],
  (data) => decodeAccount("HouseBankroll", data) as DecodedHouseBankroll,
  (value) => !value.hasActiveRound,
  "house released after the right branch round expired",
);

console.log(
  JSON.stringify({
    program_id: PROGRAM_ADDRESS,
    round_id: "0",
    merkle_right_leaf_index: merkleRightRound.merkleLeafIndex.toString(),
    merkle_round: merkleRoundId.toString(),
    merkle_depth: merkleRound.merkleDepth,
    merkle_leaf_index: merkleRound.merkleLeafIndex.toString(),
    two_bet_round: twoBetRoundId.toString(),
    two_bet_crash_bps: twoBetCrashBps,
    two_bet_payout: String(twoBetRound.actualPayout),
    zero_bet_round: zeroBetRoundId.toString(),
    follow_up_round: followUpRoundId.toString(),
    crash_bps: crashBps(seed, 0n),
    paid_lamports: String(bet.maxPayoutLamports),
    cooldown_seconds: 86_400,
    expired_round: "1",
    refunded_lamports: String(refundedBet.stakeLamports),
    swept_lamports: String(released),
    status: "passed",
  }),
);
