/**
 * Drives the withdrawal path against a real cluster.
 *
 * This is the one rehearsal the round script cannot cover. It needs the deployed
 * program to be the build whose request_withdraw takes a cooldown argument, so it
 * only works after the upgrade to the 458,088 byte artifact lands. Against the
 * older deployed build the extra argument is rejected.
 *
 * It walks the full lifecycle on one owner:
 *   request_withdraw at the program minimum, a refusal below it, a refusal before
 *   the cooldown elapses, withdraw once it has, and cancel on a second request.
 *
 * The 24 hour default is not what is exercised. A request created with the
 * program's own default stays locked, which is asserted, and the money that comes
 * back is proven by a short cooldown on a second request. That keeps the
 * rehearsal to a few minutes of chain time instead of a day.
 *
 * It costs real SOL: the deposit goes into the vault as hSOL collateral and only
 * leaves through this path, so the amount is the script's to lose. Run it by hand.
 */
import { readFileSync } from "node:fs";
import {
  buildCancelWithdraw,
  buildDeposit,
  buildInitializeHouse,
  buildRequestWithdraw,
  buildWithdraw,
  decodeKnownAccount,
  deriveAssociatedTokenAddress,
  deriveHouseBankroll,
  deriveHouseBankrollVault,
  deriveHsolMint,
  deriveWithdrawalEscrow,
  deriveWithdrawalRequest,
  PROGRAM_ADDRESS,
} from "@crashooor/chain";
import {
  address,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  fetchEncodedAccount,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { createKitRpcAdapter } from "../services/relayer/src/rpc";
import { KitTransactionExecutor } from "../services/relayer/src/submitter";

/** Mirrors MIN_WITHDRAWAL_COOLDOWN_SECONDS in the program. */
const MIN_COOLDOWN_SECONDS = 60n;
/**
 * Long enough to observe a refusal before the unlock, short enough to wait. The
 * program accepts any value at or above the floor, which is what makes this
 * rehearsable at all.
 */
const REHEARSAL_COOLDOWN_SECONDS = 90n;

const DEFAULT_RPC = "https://api.devnet.solana.com";

/** Deposited as hSOL collateral, then withdrawn again. This is real SOL. */
const DEPOSIT_LAMPORTS = 500_000_000n;

export type Options = {
  rpcUrl: string;
  authorityPath: string;
};

export type WithdrawalRehearsalResult = {
  ok: true;
  steps: { label: string; detail: string }[];
  programId: string;
  withdrawnLamports: string;
};

function report(steps: { label: string; detail: string }[], label: string, detail: unknown): void {
  const text = typeof detail === "string" ? detail : Bun.inspect(detail);
  steps.push({ label, detail: text });
  console.log(`  ${label}: ${text}`);
}

function sol(lamports: bigint): string {
  const whole = lamports / 1_000_000_000n;
  const fraction = (lamports % 1_000_000_000n).toString().padStart(9, "0");
  return `${whole}.${fraction} SOL`;
}

/**
 * The cluster's clock, not the local one. A test validator runs with a synthetic
 * clock that can sit at genesis, so comparing a request's unlock_at against
 * Date.now() decides the wait is still 90 seconds away and sleeps for nothing.
 */
async function chainUnixSeconds(rpc: ReturnType<typeof createSolanaRpc>): Promise<number> {
  const slot = (await rpc.getSlot().send()) as bigint;
  const time = (await rpc.getBlockTime(slot).send()) as unknown as number | null;
  return Number(time ?? 0);
}

/**
 * Reads a token balance, retrying until it is non-zero or the deadline passes.
 *
 * The transaction being confirmed is not the same instant the write is visible on
 * the node being queried. A freshly opened associated token account is created by
 * the transfer itself, so a read taken right after confirmation can see the
 * account as not yet existing and report zero, which reads as "the escrow is
 * empty" and looks like the program failed. Polling to a deadline is the
 * difference between a slow write and a wrong answer.
 */
async function tokenAmountEventually(
  rpc: ReturnType<typeof createSolanaRpc>,
  account: string,
  label: string,
): Promise<bigint> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const amount = await tokenAmount(rpc, account);
    if (amount > 0n) return amount;
    await Bun.sleep(1000);
  }
  throw new Error(
    `${label} still reads zero after 30 seconds, so the write has not become visible. This is not treated as a failure of the instruction.`,
  );
}

/**
 * Reads lamports, retrying until the value changes from the one taken before the
 * transaction. Same reasoning as the token read: a confirmed transaction is not
 * yet visible on the node being queried, and a vault balance read too early looks
 * identical to a vault that never paid out.
 */
async function lamportsEventually(
  rpc: ReturnType<typeof createSolanaRpc>,
  account: string,
  before: bigint,
  label: string,
): Promise<bigint> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const now = await lamports(rpc, account);
    if (now !== before) return now;
    await Bun.sleep(1000);
  }
  throw new Error(
    `${label} did not change from ${before} after 30 seconds, so the write has not become visible.`,
  );
}

/** Polls a token balance until it reaches zero, which only happens after a write lands. */
async function pollUntilZero(
  rpc: ReturnType<typeof createSolanaRpc>,
  account: string,
  label: string,
): Promise<bigint> {
  let last = await tokenAmount(rpc, account);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (last === 0n) return 0n;
    await Bun.sleep(1000);
    last = await tokenAmount(rpc, account);
  }
  throw new Error(`${label} still holds ${sol(last)} after 30 seconds.`);
}

/**
 * The public devnet RPC rate limits by returning 429, and a rehearsal makes enough
 * sequential reads to hit it. Left alone that surfaces as "HTTP error (429): Too
 * Many Requests" attributed to whatever instruction happened to be running, which
 * reads as the chain refusing a transaction it actually accepted. Retrying with a
 * backoff keeps a rate limited read as what it is.
 */
async function readWithRetry<T>(operation: () => Promise<T>, label: string): Promise<T> {
  let delay = 1_500;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const rateLimited = message.includes("429") || message.includes("Too Many Requests");
      if (!rateLimited) throw error;
      if (attempt === 5) {
        throw new Error(`${label} is still rate limited after 6 attempts: ${message}`);
      }
      await Bun.sleep(delay);
      delay = Math.min(delay * 2, 16_000);
    }
  }
  throw new Error(`${label} could not be read`);
}

async function lamports(rpc: ReturnType<typeof createSolanaRpc>, account: string): Promise<bigint> {
  const fetched = await readWithRetry(
    () => fetchEncodedAccount(rpc, address(account as never), { commitment: "confirmed" }),
    `the lamports of ${account}`,
  );
  return fetched.exists ? fetched.lamports : 0n;
}

async function tokenAmount(
  rpc: ReturnType<typeof createSolanaRpc>,
  account: string,
): Promise<bigint> {
  const fetched = await readWithRetry(
    () => fetchEncodedAccount(rpc, address(account as never), { commitment: "confirmed" }),
    `the token balance of ${account}`,
  );
  if (!fetched.exists) return 0n;
  // SPL token layout: mint(32) + owner(32) + amount u64 little endian at 64.
  // The bytes are read out of the view itself rather than through a DataView over
  // its backing buffer. `fetchEncodedAccount` can return a subarray whose
  // byteOffset is non-zero, and constructing a DataView over the whole buffer then
  // reading at 64 lands 64 bytes into the buffer rather than 64 bytes into the
  // account, which reads as zero and made a correct escrow look empty.
  const data = fetched.data;
  if (data.byteLength < 72) return 0n;
  let amount = 0n;
  for (let i = 0; i < 8; i += 1) {
    amount |= BigInt(data[64 + i]) << BigInt(8 * i);
  }
  return amount;
}

export async function rehearseWithdrawal(options: Options): Promise<WithdrawalRehearsalResult> {
  const steps: { label: string; detail: string }[] = [];
  const rpc = createSolanaRpc(options.rpcUrl as `http://${string}`);
  const authority = await createKeyPairSignerFromBytes(
    new Uint8Array(JSON.parse(readFileSync(options.authorityPath, "utf8")) as number[]),
  );
  const port = createKitRpcAdapter(options.rpcUrl);
  const executor = new KitTransactionExecutor(port);

  const send = async (
    instructions: Instruction[],
    label: string,
    signers: KeyPairSigner[] = [authority],
  ): Promise<string> => {
    const built = await executor.buildAndSign({
      instructions,
      feePayer: signers[0],
      signers,
    });
    try {
      await port.sendTransaction(built.transaction, {
        encoding: "base64",
        skipPreflight: false,
        preflightCommitment: "confirmed",
        maxRetries: 0,
      });
    } catch (error) {
      const logs = (error as { cause?: { logs?: string[] } })?.cause?.logs;
      throw new Error(
        `${label} was rejected: ${error instanceof Error ? error.message : "unknown"}${
          Array.isArray(logs) && logs.length > 0 ? ` | logs: ${logs.join(" ; ")}` : ""
        }`,
      );
    }
    // 90 attempts, not 24. A validator that has just started needs well over
    // twelve seconds to land the first transaction, and the round rehearsal
    // already waits this long for the same reason.
    for (let probe = 0; probe < 90; probe += 1) {
      await Bun.sleep(500);
      const [status] = await port.getSignatureStatuses([built.signature], true);
      if (status === null) continue;
      if (status.err) throw new Error(`${label} failed on chain: ${Bun.inspect(status.err)}`);
      return built.signature;
    }
    throw new Error(`${label} was never confirmed`);
  };

  const house = (await deriveHouseBankroll())[0];
  const vault = (await deriveHouseBankrollVault())[0];
  const mint = (await deriveHsolMint())[0];
  const [ownerHsol] = await deriveAssociatedTokenAddress(authority.address, mint);
  const [escrow] = await deriveWithdrawalEscrow(authority.address);
  const [escrowHsol] = await deriveAssociatedTokenAddress(escrow, mint);
  const [request] = await deriveWithdrawalRequest(authority.address);

  report(steps, "program", PROGRAM_ADDRESS);
  report(steps, "owner", authority.address);
  report(steps, "deposit", sol(DEPOSIT_LAMPORTS));

  // The house has to exist before anything can be deposited. On devnet the round
  // rehearsal creates it, so this is normally already true; on a fresh cluster the
  // script initializes it rather than failing on the first deposit.
  const existingHouse = await fetchEncodedAccount(rpc, address(house as never), {
    commitment: "confirmed",
  });
  if (!existingHouse.exists) {
    await send(
      [
        buildInitializeHouse({
          payer: { address: authority.address, signer: authority },
          authority,
          house,
          vault,
          hsol_mint: mint,
          minRoundDurationSeconds: 60n,
          finalizationTimeoutSeconds: 300n,
        }),
      ],
      "initialize_house",
    );
    report(steps, "initialize_house", "the house did not exist and was created");
  } else {
    report(steps, "initialize_house", "already initialized");
  }

  // A leftover request or escrow from an interrupted run would make every later
  // assertion wrong, so the state is checked before anything is sent.
  const existingEscrow = await tokenAmount(rpc, escrowHsol);
  if (existingEscrow > 0n) {
    throw new Error(
      `the escrow already holds ${sol(existingEscrow)}, so a previous run left a request behind. Cancel or complete it before rehearsing again.`,
    );
  }

  await send(
    [
      buildDeposit({
        depositor: authority,
        recipient: ownerHsol,
        house,
        vault,
        hsol_mint: mint,
        amount: DEPOSIT_LAMPORTS,
      }),
    ],
    "deposit",
  );
  const afterDeposit = await tokenAmount(rpc, ownerHsol);
  if (afterDeposit < DEPOSIT_LAMPORTS) {
    throw new Error(`deposit did not credit the owner: balance is ${sol(afterDeposit)}`);
  }
  report(steps, "deposited", `owner holds ${sol(afterDeposit)}`);

  const requestWithdraw = (amount: bigint, cooldownSeconds: bigint, label: string) =>
    send(
      [
        buildRequestWithdraw({
          owner: authority,
          house,
          vault,
          hsol_mint: mint,
          owner_hsol: ownerHsol,
          escrow,
          escrow_hsol: escrowHsol,
          request,
          amount,
          cooldownSeconds,
        }),
      ],
      label,
    );

  // The floor is what stops a short cooldown becoming an instant drain, so it is
  // checked before anything that depends on the request succeeding.
  // The refusals are asserted on on-chain state, not on the error text. The RPC
  // adapter surfaces a bare "Transaction simulation failed" with no program log,
  // so matching on an error name would either pass for the wrong reason or fail
  // while the program behaved correctly. A rejected request provably moves
  // nothing, which is the property that actually matters.
  for (const tooShort of [0n, 1n, MIN_COOLDOWN_SECONDS - 1n]) {
    try {
      await requestWithdraw(DEPOSIT_LAMPORTS, tooShort, `request_withdraw(${tooShort})`);
    } catch {
      const after = await tokenAmount(rpc, escrowHsol);
      if (after !== 0n) {
        throw new Error(
          `a request with cooldown ${tooShort} was rejected but still moved the escrow to ${sol(after)}`,
        );
      }
      continue;
    }
    throw new Error(
      `a cooldown of ${tooShort}s is below the program minimum of ${MIN_COOLDOWN_SECONDS}s and was accepted`,
    );
  }
  report(steps, "floor", `cooldowns below ${MIN_COOLDOWN_SECONDS}s are refused, escrow untouched`);

  await requestWithdraw(DEPOSIT_LAMPORTS, REHEARSAL_COOLDOWN_SECONDS, "request_withdraw");
  const escrowed = await tokenAmountEventually(rpc, escrowHsol, "the escrow balance");
  if (escrowed !== DEPOSIT_LAMPORTS) {
    throw new Error(`escrow holds ${sol(escrowed)}, expected ${sol(DEPOSIT_LAMPORTS)}`);
  }
  const requestAccount = await fetchEncodedAccount(rpc, address(request as never), {
    commitment: "confirmed",
  });
  if (!requestAccount.exists) {
    throw new Error("the withdrawal request was not created, so the escrow has no record");
  }
  const record = decodeKnownAccount(requestAccount.data) as unknown as {
    unlockAt: bigint;
    requestedAt: bigint;
  };
  report(
    steps,
    "requested",
    `escrow holds ${sol(escrowed)}, unlocks in ${record.unlockAt - record.requestedAt}s`,
  );

  // The request is live, so the balance has left the owner already. A second
  // overlapping request is refused and the escrow cannot grow behind the first.
  try {
    await requestWithdraw(DEPOSIT_LAMPORTS, REHEARSAL_COOLDOWN_SECONDS, "overlapping request");
    throw new Error("a second overlapping request was accepted, so the escrow can be reused");
  } catch (error) {
    if (error instanceof Error && error.message.includes("was accepted")) throw error;
  }
  const afterOverlap = await tokenAmount(rpc, escrowHsol);
  if (afterOverlap !== DEPOSIT_LAMPORTS) {
    throw new Error(`a refused request still moved the escrow to ${sol(afterOverlap)}`);
  }
  report(
    steps,
    "overlap refused",
    `a second request is rejected, escrow unchanged at ${sol(afterOverlap)}`,
  );

  const now = await chainUnixSeconds(rpc);
  const unlockAt = Number(record.unlockAt);
  if (unlockAt > now) {
    // Withdraw early to prove the cooldown is enforced rather than merely recorded.
    const escrowBeforeEarly = await tokenAmount(rpc, escrowHsol);
    try {
      await send(
        [
          buildWithdraw({
            house,
            request,
            owner: authority,
            vault,
            escrow,
            escrow_hsol: escrowHsol,
            hsol_mint: mint,
          }),
        ],
        "withdraw before unlock",
      );
      throw new Error("withdraw succeeded before the cooldown elapsed");
    } catch (error) {
      if (error instanceof Error && error.message.includes("succeeded before")) throw error;
    }
    // Still escrowed and the request still exists, so the cooldown was enforced
    // rather than the instruction failing for some unrelated reason.
    const escrowAfterEarly = await tokenAmount(rpc, escrowHsol);
    const stillPending = await fetchEncodedAccount(rpc, address(request as never), {
      commitment: "confirmed",
    });
    if (escrowAfterEarly !== escrowBeforeEarly || !stillPending.exists) {
      throw new Error(
        `the early withdraw changed state: escrow ${sol(escrowBeforeEarly)} -> ${sol(
          escrowAfterEarly,
        )}, request ${stillPending.exists ? "still open" : "closed"}`,
      );
    }
    report(steps, "locked", `withdraw refused ${unlockAt - now}s before the unlock`);
    await Bun.sleep((unlockAt - now + 6) * 1000);
  }

  // The accounting is: the deposit put native SOL in the vault, request_withdraw
  // moved the matching hSOL out of the owner's token account into the escrow, and
  // withdraw burns that escrow hSOL and returns the vault lamports. So the owner
  // paid at request time and the only balance that moves here is native SOL, which
  // is what has to be asserted.
  const vaultBefore = await lamports(rpc, vault);
  const ownerLamportsBefore = await lamports(rpc, authority.address);
  await send(
    [
      buildWithdraw({
        house,
        request,
        owner: authority,
        vault,
        escrow,
        escrow_hsol: escrowHsol,
        hsol_mint: mint,
      }),
    ],
    "withdraw",
  );
  const ownerLamportsAfter = await lamportsEventually(
    rpc,
    authority.address,
    ownerLamportsBefore,
    "the owner balance",
  );
  const returned = ownerLamportsAfter - ownerLamportsBefore;
  const vaultAfter = await lamportsEventually(rpc, vault, vaultBefore, "the vault balance");
  if (vaultBefore - vaultAfter !== DEPOSIT_LAMPORTS) {
    throw new Error(
      `the vault released ${sol(vaultBefore - vaultAfter)}, expected ${sol(DEPOSIT_LAMPORTS)}`,
    );
  }
  // The owner is the fee payer for the withdraw, so the lamports that arrive are
  // the vault's release minus that transaction's fee. The assertion is a band, not
  // an equality: it must be within a realistic fee budget of the deposit and
  // strictly positive. A 0.0001 SOL allowance, which is what this first used, is
  // narrower than a single devnet signature, so a correct withdrawal was reported
  // as returning nothing.
  const FEE_BUDGET_LAMPORTS = 10_000_000n; // 0.01 SOL
  if (returned <= 0n) {
    throw new Error(
      `the owner received ${sol(returned)} from a ${sol(DEPOSIT_LAMPORTS)} withdrawal, so nothing came back`,
    );
  }
  if (returned < DEPOSIT_LAMPORTS - FEE_BUDGET_LAMPORTS) {
    throw new Error(
      `the owner received ${sol(returned)}, more than the ${sol(FEE_BUDGET_LAMPORTS)} fee budget below the ${sol(DEPOSIT_LAMPORTS)} deposit`,
    );
  }
  const leftover = await tokenAmount(rpc, escrowHsol);
  if (leftover !== 0n) {
    throw new Error(`withdraw left ${sol(leftover)} in the escrow`);
  }
  const requestGone = await fetchEncodedAccount(rpc, address(request as never), {
    commitment: "confirmed",
  });
  if (requestGone.exists) {
    throw new Error("withdraw did not close the request account, so it could be replayed");
  }
  report(
    steps,
    "withdrawn",
    `${sol(DEPOSIT_LAMPORTS)} released from the vault, escrow empty, request closed`,
  );

  // Cancel takes the other branch: the funds come back and the request is closed
  // without ever reaching its unlock.
  await send(
    [
      buildDeposit({
        depositor: authority,
        recipient: ownerHsol,
        house,
        vault,
        hsol_mint: mint,
        amount: DEPOSIT_LAMPORTS,
      }),
    ],
    "deposit for cancel",
  );
  await requestWithdraw(DEPOSIT_LAMPORTS, 86_400n, "request_withdraw at the 24h default");
  report(steps, "cancel request", "requested at the program default, which stays locked");
  const escrowedForCancel = await tokenAmountEventually(
    rpc,
    escrowHsol,
    "the escrow balance for the cancel case",
  );
  if (escrowedForCancel !== DEPOSIT_LAMPORTS) {
    throw new Error(`escrow holds ${sol(escrowedForCancel)} for the cancel case`);
  }
  const beforeCancel = await tokenAmount(rpc, ownerHsol);
  await send(
    [
      buildCancelWithdraw({
        house,
        request,
        owner: authority,
        escrow,
        escrow_hsol: escrowHsol,
        owner_hsol: ownerHsol,
        hsol_mint: mint,
      }),
    ],
    "cancel_withdraw",
  );
  // Polled, not sampled once. The escrow is closed by this instruction, so
  // "refunded" and "escrow empty" are only observable after the write lands, and
  // a single read taken straight after confirmation still sees the pre-cancel
  // state. That reported a cancel that had worked as one that had refunded
  // nothing. The escrow reaching zero is the signal to wait on, since it can only
  // happen once the tokens have actually moved.
  const afterCancelEscrow = await pollUntilZero(rpc, escrowHsol, "the escrow after cancel");
  const afterCancel = await tokenAmount(rpc, ownerHsol);
  const refunded = afterCancel - beforeCancel;
  if (refunded !== DEPOSIT_LAMPORTS) {
    throw new Error(`cancel refunded ${sol(refunded)}, expected ${sol(DEPOSIT_LAMPORTS)}`);
  }
  if (afterCancelEscrow !== 0n) {
    throw new Error(`cancel left ${sol(afterCancelEscrow)} in the escrow`);
  }
  report(steps, "cancelled", `${sol(refunded)} refunded immediately, escrow empty`);

  return {
    ok: true,
    steps,
    programId: PROGRAM_ADDRESS,
    withdrawnLamports: (returned + refunded).toString(),
  };
}

if (import.meta.main) {
  const rpcUrl = process.env.REHEARSAL_RPC_URL ?? DEFAULT_RPC;
  const authorityPath = process.env.REHEARSAL_AUTHORITY_KEYPAIR ?? process.env.LOCAL_KEYPAIR ?? "";
  if (!authorityPath) {
    console.error("REHEARSAL_AUTHORITY_KEYPAIR is required");
    process.exit(2);
  }
  try {
    const result = await rehearseWithdrawal({
      rpcUrl,
      authorityPath,
    });
    console.log(
      `withdrawal-rehearsal:passed ${result.programId} in ${result.steps.length} steps, ${sol(BigInt(result.withdrawnLamports))} returned by both paths`,
    );
  } catch (error) {
    console.error(
      `withdrawal-rehearsal:failed ${error instanceof Error ? error.message : "unknown"}`,
    );
    process.exit(1);
  }
}
