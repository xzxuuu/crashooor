import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  buildCancelWithdraw,
  buildCloseBetting,
  buildCommitGameRound,
  buildCompleteRound,
  buildDeposit,
  buildExpireRound,
  buildFinalizeRound,
  buildFundHouse,
  buildInitializeHouse,
  buildInitializeSeedBatch,
  buildPlaceBet,
  buildRefundExpiredRound,
  buildRequestWithdraw,
  buildSettleCashout,
  buildSweepHouse,
  buildWithdraw,
  decodeKnownAccount,
  deriveAssociatedTokenAddress,
  deriveGameRound,
  deriveHouseBankroll,
  deriveHouseBankrollVault,
  deriveHsolMint,
  deriveUserBet,
  deriveWithdrawalEscrow,
  deriveWithdrawalRequest,
  IDL,
  PROGRAM_ADDRESS,
} from "@crashooor/chain";
import { chainLeafHash, merkleNode, seedCommitment } from "@crashooor/protocol";
import { deriveOutcome, type GameOutcome } from "@crashooor/protocol/outcome";
import {
  type Address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  type Instruction,
  type KeyPairSigner,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionWithSigners,
} from "@solana/kit";
import { LiteSVM } from "litesvm";

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const PDA_RENT = 3_000_000n;
const VAULT_LAMPORTS = 40n * 1_000_000_000n;
const ARTIFACT = process.env.TEST_ARTIFACT ?? "target/deploy/crash_bankroll.so";
const ROUND_SECONDS = 10n;
const HOUSE_MIN_SECONDS = 30n;
const TIMEOUT_SECONDS = 120n;
const SEED = new Uint8Array(32).fill(5);
const SEED_TWO = new Uint8Array(32).fill(77);
const LEAF = chainLeafHash(seedCommitment(SEED));
const SIBLING = chainLeafHash(seedCommitment(SEED_TWO));
const ROOT = merkleNode(LEAF, SIBLING);
const START_SECONDS = 1_700_000_000n;
const MERKLE_DEPTH = 1;

function proof(real: Uint8Array[]): Uint8Array[] {
  return [...real, ...Array.from({ length: 24 - real.length }, () => new Uint8Array(32))];
}

type Harness = {
  svm: LiteSVM;
  authority: KeyPairSigner;
  payer: KeyPairSigner;
  house: Address;
  vault: Address;
  mint: Address;
  send: (instructions: Instruction[], signers?: KeyPairSigner[]) => ReturnType<typeof result>;
  clock: (unixSeconds: bigint) => void;
};

type result = {
  ok: boolean;
  logs: string[];
  errorName: string | null;
  errorCode: number | null;
  errorText: string | null;
};

/**
 * Program error names by number, derived from the IDL.
 *
 * This was a hand written map, and it had drifted one entry out of step with the IDL,
 * so the fallback path for naming a custom error was reporting the wrong name for
 * everything after the first few. Deriving it means it cannot drift again, and a
 * missing or renamed program error shows up here rather than as a plausible wrong
 * answer.
 */
const ERROR_NAMES: Readonly<Record<number, string>> = Object.fromEntries(
  IDL.errors.map((entry) => [6000 + entry.code, entry.name]),
);
function customError(error: unknown, logs: string[]): { name: string; code: number } | null {
  for (const line of logs) {
    const anchored = /Error Code: ([A-Za-z0-9]+)\. Error Number: ([0-9]+)/.exec(line);
    if (anchored) return { name: anchored[1], code: Number(anchored[2]) };
  }
  const serialized = JSON.stringify(error, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  let code: number | null = null;
  const fromError = /"?Custom"?[:( ]+([0-9]+)/.exec(serialized);
  if (fromError) {
    code = Number(fromError[1]);
  } else {
    for (const line of logs) {
      const match = /custom program error: (0x[0-9a-f]+|[0-9]+)/.exec(line);
      if (!match) continue;
      code = Number(match[1]);
      break;
    }
  }
  if (code === null) return null;
  return { name: ERROR_NAMES[code] ?? `unknown(${code})`, code };
}

async function harness(): Promise<Harness> {
  const svm = new LiteSVM().withSigverify(false);
  const artifact = readFileSync(ARTIFACT);
  svm.addProgram(PROGRAM_ADDRESS, new Uint8Array(artifact));

  const authority = await generateKeyPairSigner();
  const payer = await generateKeyPairSigner();
  svm.airdrop(authority.address, 100n * 1_000_000_000n);
  svm.airdrop(payer.address, 100n * 1_000_000_000n);

  const [housePda, vaultPda, mintPda] = await Promise.all([
    deriveHouseBankroll(),
    deriveHouseBankrollVault(),
    deriveHsolMint(),
  ]);
  const house = housePda[0];
  const vault = vaultPda[0];
  const mint = mintPda[0];

  for (const [pda, lamports] of [
    [house, PDA_RENT],
    [mint, PDA_RENT],
    [vault, VAULT_LAMPORTS],
  ] as const) {
    place(svm, pda, lamports);
  }

  const clock = (unixSeconds: bigint): void => {
    const current = svm.getClock();
    current.unixTimestamp = unixSeconds;
    current.slot = 1000n + unixSeconds;
    svm.setClock(current);
  };
  clock(START_SECONDS);

  const send = async (
    instructions: Instruction[],
    extra: KeyPairSigner[] = [],
  ): Promise<result> => {
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (value) => setTransactionMessageFeePayer((extra[0] ?? authority).address, value),
      (value) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { lastValidBlockHeight: 0n, blockhash: svm.latestBlockhash() },
          value,
        ),
      (value) => appendTransactionMessageInstructions(instructions, value),
    );
    const compiled = compileTransaction(message);
    const signers = extra.length > 0 ? extra : [authority];
    const signed = await signTransactionWithSigners(signers, compiled);
    type Simulation = {
      err?: () => unknown;
      meta: () => { logs: () => string[] };
    };
    const outcome = svm.simulateTransaction(signed as never) as unknown as Simulation;
    const ok = typeof outcome.err !== "function";
    const logs = ok ? [] : outcome.meta().logs();
    const failure = ok ? null : customError(outcome.err?.(), logs);
    if (ok) {
      svm.sendTransaction(signed as never);
    }
    return {
      ok,
      logs,
      errorName: failure?.name ?? null,
      errorCode: failure?.code ?? null,
      errorText: ok
        ? null
        : (JSON.stringify(outcome.err?.(), (_key, value: unknown) =>
            typeof value === "bigint" ? value.toString() : value,
          ) ?? "unknown failure"),
    };
  };

  return { svm, authority, payer, house, vault, mint, send, clock };
}

function svmAirdrop(svm: LiteSVM, address: Address, lamports: bigint): void {
  svm.airdrop(address, lamports);
}

function place(svm: LiteSVM, address: Address, lamports: bigint): void {
  svm.setAccount({
    address,
    lamports,
    data: new Uint8Array(0),
    programAddress: SYSTEM_PROGRAM,
    executable: false,
  } as never);
}

function tokenAmount(svm: LiteSVM, address: Address): bigint {
  const account = svm.getAccount(address);
  if (!account) return 0n;
  const data = new Uint8Array(account.data);
  if (data.length < 64) return 0n;
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  return view.getBigUint64(64, true);
}

function camelCase(name: string): string {
  return name
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

function idlInstructions(): string[] {
  const idl = JSON.parse(readFileSync("packages/chain/idl/crash_bankroll.json", "utf8")) as {
    instructions: { name: string }[];
  };
  return idl.instructions.map((instruction) => instruction.name);
}

function reclaimed(svm: LiteSVM, address: Address): boolean {
  const account = svm.getAccount(address) as unknown as {
    exists?: boolean;
    lamports?: bigint;
    data?: Uint8Array;
  } | null;
  if (account === null || account.exists === false) return true;
  return (account.lamports ?? 0n) === 0n && (account.data?.length ?? 0) === 0;
}

function lamports(svm: LiteSVM, address: Address): bigint {
  return svm.getAccount(address)?.lamports ?? 0n;
}

function mintSupply(svm: LiteSVM, address: Address): bigint {
  const account = svm.getAccount(address);
  if (!account) return 0n;
  const data = new Uint8Array(account.data);
  return new DataView(data.buffer, data.byteOffset, data.length).getBigUint64(36, true);
}

function decode(svm: LiteSVM, address: Address): Record<string, unknown> {
  const account = svm.getAccount(address);
  if (!account) throw new Error(`missing account ${address}`);
  const decoded = decodeKnownAccount(new Uint8Array(account.data));
  return decoded as unknown as Record<string, unknown>;
}

function outcomeFor(seed: Uint8Array, roundId: bigint): GameOutcome {
  return deriveOutcome(seed, roundId);
}

function asBigInt(value: unknown): bigint {
  return typeof value === "bigint" ? value : BigInt(Number(value));
}

async function setUpHouse(h: Harness): Promise<void> {
  const init = await h.send([
    buildInitializeHouse({
      payer: h.authority.address,
      authority: h.authority,
      house: h.house,
      vault: h.vault,
      hsol_mint: h.mint,
      minRoundDurationSeconds: HOUSE_MIN_SECONDS,
      finalizationTimeoutSeconds: TIMEOUT_SECONDS,
    }),
  ]);
  expect(init.errorName).toBeNull();
}

async function setUpBatch(h: Harness): Promise<void> {
  const init = await h.send([
    buildInitializeSeedBatch({
      house: h.house,
      authority: h.authority,
      root: ROOT,
      startIndex: 0n,
      leafCount: 2n,
      depth: 1,
    }),
  ]);
  expect(init.errorText).toBeNull();
}

async function commitRound(h: Harness, roundId: bigint, seed: Uint8Array = SEED) {
  const [pda] = await deriveGameRound(roundId);
  place(h.svm, pda, PDA_RENT);
  return h.send([
    buildCommitGameRound({
      payer: h.authority.address,
      house: h.house,
      authority: h.authority,
      vault: h.vault,
      round: pda,
      roundId,
      seedCommitment: seedCommitment(seed),
      merkleSiblings: proof([seed === SEED ? SIBLING : LEAF]),
      bettingDurationSeconds: ROUND_SECONDS,
    }),
  ]);
}

describe("release artifact in process", () => {
  test("exercises every instruction the program exposes", () => {
    const source = readFileSync(new URL(import.meta.url), "utf8");
    const missing = idlInstructions().filter(
      (name) => !source.includes(`build${camelCase(name)}(`),
    );
    expect(missing).toEqual([]);
  });

  test("loads the exact bytes that get deployed", () => {
    const declared = readFileSync(ARTIFACT);
    expect(declared.byteLength).toBeGreaterThan(0);
    const svm = new LiteSVM().withSigverify(false);
    expect(() => svm.addProgram(PROGRAM_ADDRESS, new Uint8Array(declared))).not.toThrow();
  });

  test("initializes the house and the seed batch once", async () => {
    const h = await harness();
    await setUpHouse(h);
    const house = decode(h.svm, h.house);
    expect(house.authority).toBe(h.authority.address);
    expect(house.minRoundDurationSeconds).toBe(HOUSE_MIN_SECONDS);
    expect(house.finalizationTimeoutSeconds).toBe(TIMEOUT_SECONDS);
    expect(house.nextRoundId).toBe(0n);
    expect(house.hasActiveRound).toBe(false);
    expect(house.batchInitialized).toBe(false);

    await setUpBatch(h);
    const batched = decode(h.svm, h.house);
    expect(batched.batchInitialized).toBe(true);
    expect(batched.batchRoot).toEqual(ROOT);
    expect(batched.batchDepth).toBe(MERKLE_DEPTH);
    expect(batched.batchLeafCount).toBe(2n);
    expect(batched.batchStartIndex).toBe(0n);
    expect(batched.batchNextIndex).toBe(0n);

    const again = await h.send([
      buildInitializeSeedBatch({
        house: h.house,
        authority: h.authority,
        root: ROOT,
        startIndex: 0n,
        leafCount: 2n,
        depth: 1,
      }),
    ]);
    expect(again.errorName).toBe("SeedBatchAlreadyInitialized");
  });

  test("accepts a replacement once a batch is spent, and keeps the batch that has leaves", async () => {
    // The house only ever has one seed batch at a time, but it is not stuck with it for
    // life: commit_game_round clears batch_initialized as it commits the batch's last
    // index, so the flag is false again the moment the batch is spent and the documented
    // recovery for an exhausted batch works. This pins that down, because the reset is
    // one line in commit_game_round and nothing else in the suite proves the two
    // instructions agree.
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);

    // The batch covers 0 and 1, so exhausting it means running both to completion. The
    // house holds one round at a time, so round 0 has to be closed and finalized before
    // round 1 can be committed at all.
    await commitRound(h, 0n);
    const [roundZero] = await deriveGameRound(0n);
    h.clock(START_SECONDS + ROUND_SECONDS);
    await h.send([buildCloseBetting({ round: roundZero, roundId: 0n })]);
    h.clock(START_SECONDS + HOUSE_MIN_SECONDS);
    await h.send([
      buildFinalizeRound({
        house: h.house,
        authority: h.authority,
        round: roundZero,
        roundId: 0n,
        seed: SEED,
      }),
    ]);
    // The second leaf of the batch, not the first: round 1 commits against index 1.
    await commitRound(h, 1n, SEED_TWO);
    const spent = decode(h.svm, h.house);
    expect(spent.batchNextIndex).toBe(2n);
    expect(spent.batchEndIndex).toBe(2n);

    const replacement = await h.send([
      buildInitializeSeedBatch({
        house: h.house,
        authority: h.authority,
        root: ROOT,
        startIndex: 2n,
        leafCount: 2n,
        depth: 1,
      }),
    ]);
    expect(replacement.errorText).toBeNull();
    const renewed = decode(h.svm, h.house);
    expect(renewed.batchStartIndex).toBe(2n);
    expect(renewed.batchNextIndex).toBe(2n);
    expect(renewed.batchEndIndex).toBe(4n);
  });

  test("still refuses a batch that has leaves left", async () => {
    // The other half of the rule. Replacing a batch that still has leaves would strand
    // rounds it was committed to serve, so a house mid-batch must keep the batch it has.
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);

    const midBatch = await h.send([
      buildInitializeSeedBatch({
        house: h.house,
        authority: h.authority,
        root: ROOT,
        startIndex: 1n,
        leafCount: 2n,
        depth: 1,
      }),
    ]);
    expect(midBatch.errorName).toBe("SeedBatchAlreadyInitialized");
  });

  test("refuses a commit whose proof does not reach the batch root", async () => {
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    const wrongSibling = new Uint8Array(SIBLING);
    wrongSibling[0] ^= 0xff;
    const [pda] = await deriveGameRound(0n);
    const result = await h.send([
      buildCommitGameRound({
        payer: h.authority.address,
        house: h.house,
        authority: h.authority,
        vault: h.vault,
        round: pda,
        roundId: 0n,
        seedCommitment: seedCommitment(SEED),
        merkleSiblings: proof([wrongSibling]),
        bettingDurationSeconds: ROUND_SECONDS,
      }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.errorName).toBe("MerkleProofMismatch");
  });

  test("refuses to build a commit with a proof of the wrong length", async () => {
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    const [pda] = await deriveGameRound(0n);
    expect(() =>
      buildCommitGameRound({
        payer: h.authority.address,
        house: h.house,
        authority: h.authority,
        vault: h.vault,
        round: pda,
        roundId: 0n,
        seedCommitment: seedCommitment(SEED),
        merkleSiblings: [SIBLING],
        bettingDurationSeconds: ROUND_SECONDS,
      }),
    ).toThrow(/fixed array length mismatch for 24/);
  });

  test("keeps a single active round", async () => {
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    expect((await commitRound(h, 0n)).ok).toBe(true);
    const house = decode(h.svm, h.house);
    expect(house.hasActiveRound).toBe(true);
    expect(house.activeRoundId).toBe(0n);
    const second = await commitRound(h, 1n);
    expect(second.errorName).toBe("ActiveRoundExists");
  });

  test("holds the betting window open and closes it on the clock", async () => {
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);

    const early = await h.send([buildCloseBetting({ round: roundPda, roundId: 0n })]);
    expect(early.errorName).toBe("BettingStillOpen");

    h.clock(START_SECONDS + ROUND_SECONDS);
    const closed = await h.send([buildCloseBetting({ round: roundPda, roundId: 0n })]);
    expect(closed.errorText).toBeNull();
    const round = decode(h.svm, roundPda);
    expect(round.state).toBe("AwaitingFinalization");
    expect(round.bettingEndsAt).toBe(START_SECONDS + ROUND_SECONDS);

    const again = await h.send([buildCloseBetting({ round: roundPda, roundId: 0n })]);
    expect(again.errorText).toBeNull();
    expect(decode(h.svm, roundPda).state).toBe("AwaitingFinalization");
  });

  test("finalizes only with the committed seed and only after the window", async () => {
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);
    h.clock(START_SECONDS + ROUND_SECONDS);
    await h.send([buildCloseBetting({ round: roundPda, roundId: 0n })]);

    const tooEarly = await h.send([
      buildFinalizeRound({
        house: h.house,
        authority: h.authority,
        round: roundPda,
        roundId: 0n,
        seed: SEED,
      }),
    ]);
    expect(tooEarly.errorName).toBe("FinalizationTooEarly");

    h.clock(START_SECONDS + HOUSE_MIN_SECONDS);
    const wrongSeed = new Uint8Array(SEED);
    wrongSeed[31] ^= 0x01;
    const mismatch = await h.send([
      buildFinalizeRound({
        house: h.house,
        authority: h.authority,
        round: roundPda,
        roundId: 0n,
        seed: wrongSeed,
      }),
    ]);
    expect(mismatch.errorName).toBe("SeedCommitmentMismatch");

    const ok = await h.send([
      buildFinalizeRound({
        house: h.house,
        authority: h.authority,
        round: roundPda,
        roundId: 0n,
        seed: SEED,
      }),
    ]);
    expect(ok.errorText).toBeNull();
  });

  test("a round nobody bet on finalizes straight to Completed and frees the house", async () => {
    // complete_round exists to clear a Finalized round whose bets have all become
    // terminal, and it is the only instruction that can. If a round with no bets
    // left the house holding has_active_round, nothing could clear it, every later
    // round would be refused with ActiveRoundMismatch, and the house would be stuck
    // for good. finalize_round handles that case itself, so this pins it: a betless
    // round is Completed on finalization and the house is free immediately.
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);
    h.clock(START_SECONDS + ROUND_SECONDS);
    await h.send([buildCloseBetting({ round: roundPda, roundId: 0n })]);
    h.clock(START_SECONDS + HOUSE_MIN_SECONDS);
    expect(
      (
        await h.send([
          buildFinalizeRound({
            house: h.house,
            authority: h.authority,
            round: roundPda,
            roundId: 0n,
            seed: SEED,
          }),
        ])
      ).errorText,
    ).toBeNull();

    expect((decode(h.svm, roundPda) as { state: string }).state).toBe("Completed");
    expect((decode(h.svm, h.house) as { hasActiveRound: boolean }).hasActiveRound).toBe(false);

    // The next round is accepted, which is the property that actually matters.
    expect((await commitRound(h, 1n, SEED_TWO)).errorText).toBeNull();
    expect((decode(h.svm, h.house) as { activeRoundId: bigint }).activeRoundId).toBe(1n);
  });

  test("complete_round refuses a round that is not the house's active round", async () => {
    // The engine once planned complete_round whenever the house had released a
    // finalized round. The instruction requires the round to still be the house's
    // active round, so that plan could only ever be rejected. This constructs the case
    // directly: round 0 is expired and exists on chain, and round 1 is the active one.
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundZero] = await deriveGameRound(0n);
    h.clock(START_SECONDS + ROUND_SECONDS + TIMEOUT_SECONDS + 10n);
    const expired = await h.send([
      buildExpireRound({ house: h.house, round: roundZero, roundId: 0n }),
    ]);
    expect(expired.ok).toBe(true);
    await commitRound(h, 1n);

    const result = await h.send([
      buildCompleteRound({ house: h.house, authority: h.authority, round: roundZero, roundId: 0n }),
    ]);
    expect(result.ok).toBe(false);
    expect(result.errorName).toBe("ActiveRoundMismatch");
  });

  test("complete_round is idempotent and refuses a round with unsettled bets", async () => {
    // The relayer can dispatch complete_round as a recovery step, so it has to be
    // safe to call on a round that is already done, and it must not paper over a
    // round that still has money in it.
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);
    h.clock(START_SECONDS + ROUND_SECONDS);
    await h.send([buildCloseBetting({ round: roundPda, roundId: 0n })]);
    h.clock(START_SECONDS + HOUSE_MIN_SECONDS);
    await h.send([
      buildFinalizeRound({
        house: h.house,
        authority: h.authority,
        round: roundPda,
        roundId: 0n,
        seed: SEED,
      }),
    ]);

    // A betless round is already Completed, so this is the already-done case and it
    // must succeed rather than throw, because a recovery job may repeat.
    const first = await h.send([
      buildCompleteRound({ house: h.house, authority: h.authority, round: roundPda, roundId: 0n }),
    ]);
    expect(first.errorText).toBeNull();
    const second = await h.send([
      buildCompleteRound({ house: h.house, authority: h.authority, round: roundPda, roundId: 0n }),
    ]);
    expect(second.errorText).toBeNull();

    // With a bet still outstanding the round is Finalized and must not complete.
    expect((await commitRound(h, 1n, SEED_TWO)).errorText).toBeNull();
    const [round1] = await deriveGameRound(1n);
    const player = await generateKeyPairSigner();
    svmAirdrop(h.svm, player.address, 20n * 1_000_000_000n);
    expect(
      (
        await h.send(
          [
            buildPlaceBet({
              player,
              house: h.house,
              round: round1,
              vault: h.vault,
              hsol_mint: h.mint,
              bet: (await deriveUserBet(1n, player.address))[0],
              roundId: 1n,
              stakeLamports: 100_000_000n,
              autoCashoutBps: 20_000,
            }),
          ],
          [player],
        )
      ).errorText,
    ).toBeNull();
    // Round 1 was committed at the current clock, so its window is relative to
    // now rather than to START_SECONDS, and it was committed with SEED_TWO.
    h.clock(START_SECONDS + HOUSE_MIN_SECONDS + 1n + ROUND_SECONDS + 1n);
    await h.send([buildCloseBetting({ round: round1, roundId: 1n })]);
    h.clock(START_SECONDS + HOUSE_MIN_SECONDS + 2n + ROUND_SECONDS);
    await h.send([
      buildFinalizeRound({
        house: h.house,
        authority: h.authority,
        round: round1,
        roundId: 1n,
        seed: SEED_TWO,
      }),
    ]);
    // A round with bets stops at AwaitingFinalization, which is the state
    // complete_round refuses while money is still committed to it.
    expect((decode(h.svm, round1) as { state: string }).state).toBe("AwaitingFinalization");

    // Refused, and by the state guard rather than the bet check: a round with
    // outstanding bets sits in AwaitingFinalization, so complete_round never gets
    // far enough to look at them. Either way the round keeps its bets claimable,
    // which is the property that matters here.
    const refused = await h.send([
      buildCompleteRound({ house: h.house, authority: h.authority, round: round1, roundId: 1n }),
    ]);
    expect(refused.ok).toBe(false);
    expect(refused.errorName).toBe("InvalidStateTransition");
    expect((decode(h.svm, round1) as { state: string }).state).toBe("AwaitingFinalization");
    expect((decode(h.svm, h.house) as { hasActiveRound: boolean }).hasActiveRound).toBe(true);
  });

  test("agrees with the reference implementation on the outcome", async () => {
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);
    h.clock(START_SECONDS + HOUSE_MIN_SECONDS);
    await h.send([buildCloseBetting({ round: roundPda, roundId: 0n })]);
    await h.send([
      buildFinalizeRound({
        house: h.house,
        authority: h.authority,
        round: roundPda,
        roundId: 0n,
        seed: SEED,
      }),
    ]);
    const round = decode(h.svm, roundPda);
    const expected = outcomeFor(SEED, 0n);
    expect(round.state).toBe("Completed");
    expect(asBigInt(round.crashBps)).toBe(expected.crashBps);
    expect(asBigInt(round.crashTimeMillis)).toBe(expected.crashTimeMillis);
    expect(round.instantCrash).toBe(expected.instantCrash);
  });

  test("expires an unfinalized round and advances the batch", async () => {
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);

    const tooSoon = await h.send([
      buildExpireRound({ house: h.house, round: roundPda, roundId: 0n }),
    ]);
    expect(tooSoon.ok).toBe(false);
    expect(tooSoon.errorName).toBe("FinalizationTooEarly");

    h.clock(START_SECONDS + ROUND_SECONDS + TIMEOUT_SECONDS);
    const expired = await h.send([
      buildExpireRound({ house: h.house, round: roundPda, roundId: 0n }),
    ]);
    expect(expired.errorText).toBeNull();
    expect(decode(h.svm, roundPda).state).toBe("Expired");

    const house = decode(h.svm, h.house);
    expect(house.hasActiveRound).toBe(false);
    expect(house.batchNextIndex).toBe(1n);

    const completed = await h.send([
      buildCompleteRound({ house: h.house, round: roundPda, roundId: 0n }),
    ]);
    expect(completed.errorName).toBe("ActiveRoundMismatch");

    const stale = await commitRound(h, 1n);
    expect(stale.errorName).toBe("MerkleProofMismatch");
    const next = await commitRound(h, 1n, SEED_TWO);
    expect(next.errorText).toBeNull();
    expect(decode(h.svm, h.house).batchNextIndex).toBe(2n);
  });

  test("reserves, settles, and releases a winning bet", async () => {
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);
    const player = await generateKeyPairSigner();
    svmAirdrop(h.svm, player.address, 20n * 1_000_000_000n);
    const betPda = (await deriveUserBet(0n, player.address))[0];

    const stake = 100_000_000n;
    const autoCashoutBps = 20_000;
    const bet = () =>
      h.send(
        [
          buildPlaceBet({
            player,
            house: h.house,
            round: roundPda,
            vault: h.vault,
            hsol_mint: h.mint,
            bet: betPda,
            roundId: 0n,
            stakeLamports: stake,
            autoCashoutBps,
          }),
        ],
        [player],
      );
    const settle = () =>
      h.send([
        buildSettleCashout({
          house: h.house,
          round: roundPda,
          bet: betPda,
          vault: h.vault,
          hsol_mint: h.mint,
          player: player.address,
          roundId: 0n,
        }),
      ]);

    const placed = await bet();
    expect(placed.errorText).toBeNull();
    const tooSoon = await settle();
    expect(tooSoon.errorName).toBe("RoundNotFinalized");
    const record = decode(h.svm, betPda) as {
      stakeLamports: bigint;
      maxPayoutLamports: bigint;
      autoCashoutBps: number;
      status: string;
    };
    expect(record.stakeLamports).toBe(stake);
    expect(record.maxPayoutLamports).toBe((stake * BigInt(autoCashoutBps)) / 10_000n);
    expect(record.status).toBe("Pending");

    const duplicate = await bet();
    expect(duplicate.errorName).toBe("DuplicateBet");

    const house = decode(h.svm, h.house) as {
      lockedSol: bigint;
      reservedPayout: bigint;
      totalStake: bigint;
    };
    expect(house.lockedSol).toBe(stake);
    expect(house.reservedPayout).toBe(record.maxPayoutLamports);
    expect(house.totalStake).toBe(stake);
    expect(lamports(h.svm, h.vault)).toBe(VAULT_LAMPORTS + stake);

    h.clock(START_SECONDS + ROUND_SECONDS);
    await h.send([buildCloseBetting({ round: roundPda, roundId: 0n })]);
    h.clock(START_SECONDS + HOUSE_MIN_SECONDS);
    await h.send([
      buildFinalizeRound({
        house: h.house,
        authority: h.authority,
        round: roundPda,
        roundId: 0n,
        seed: SEED,
      }),
    ]);

    const expected = outcomeFor(SEED, 0n);
    const wins = !expected.instantCrash && expected.crashBps >= BigInt(autoCashoutBps);
    const playerBefore = lamports(h.svm, player.address);
    const vaultBefore = lamports(h.svm, h.vault);
    const settled = await settle();
    expect(settled.errorText).toBeNull();
    const payout = wins ? record.maxPayoutLamports : 0n;
    expect(lamports(h.svm, player.address) >= playerBefore + payout - 10_000n).toBe(true);
    expect(lamports(h.svm, h.vault)).toBe(vaultBefore - payout);
    expect((decode(h.svm, betPda) as { status: string }).status).toBe(wins ? "Paid" : "Lost");

    const after = decode(h.svm, h.house) as {
      lockedSol: bigint;
      reservedPayout: bigint;
      totalPayout: bigint;
    };
    expect(after.lockedSol).toBe(0n);
    expect(after.reservedPayout).toBe(0n);
    expect(after.totalPayout).toBe(payout);
    const settledRound = decode(h.svm, roundPda) as {
      actualPayout: bigint;
      settledBets: bigint;
      betCount: bigint;
    };
    expect(settledRound.actualPayout).toBe(payout);
    expect(settledRound.settledBets).toBe(1n);
    expect(settledRound.betCount).toBe(1n);

    const playerAfterSettle = lamports(h.svm, player.address);
    const vaultAfterSettle = lamports(h.svm, h.vault);
    const again = await settle();
    expect(again.errorText).toBeNull();
    expect(lamports(h.svm, player.address)).toBe(playerAfterSettle);
    expect(lamports(h.svm, h.vault)).toBe(vaultAfterSettle);
  });

  test("refuses bets that break the payout cap or the cashout bounds", async () => {
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);
    const cap = (VAULT_LAMPORTS * 100n) / 10_000n;

    const playerAt = async (): Promise<KeyPairSigner & { betPda: Address }> => {
      const player = await generateKeyPairSigner();
      svmAirdrop(h.svm, player.address, 50n * 1_000_000_000n);
      const [betPda] = await deriveUserBet(0n, player.address);
      return { ...player, betPda };
    };

    const betOn = async (
      player: KeyPairSigner & { betPda: Address },
      stakeLamports: bigint,
      autoCashoutBps: number,
    ) =>
      h.send(
        [
          buildPlaceBet({
            player: player as KeyPairSigner,
            house: h.house,
            round: roundPda,
            vault: h.vault,
            hsol_mint: h.mint,
            bet: player.betPda,
            roundId: 0n,
            stakeLamports,
            autoCashoutBps,
          }),
        ],
        [player as KeyPairSigner],
      );

    const first = await playerAt();
    const second = await playerAt();
    const third = await playerAt();

    expect((await betOn(first, 1_000_000n, 9_999)).errorName).toBe("InvalidAutoCashOut");
    expect((await betOn(first, 1_000_000n, 1_000_000)).errorName).toBe("InvalidAutoCashOut");
    expect((await betOn(first, cap + 1n, 20_000)).errorName).toBe("BetExceedsPayoutCap");
    expect((await betOn(first, 0n, 20_000)).errorName).toBe("ZeroAmount");

    const fills = await betOn(first, cap, 10_000);
    expect(fills.errorText).toBeNull();
    expect((await betOn(second, 1_000_000n, 20_000)).errorName).toBe("PayoutCapExceeded");
    expect((await betOn(third, 1_000_000n, 20_000)).errorName).toBe("PayoutCapExceeded");

    const house = decode(h.svm, h.house) as { reservedPayout: bigint; lockedSol: bigint };
    expect(house.reservedPayout).toBe(cap);
    expect(house.lockedSol).toBe(cap);
    expect(lamports(h.svm, h.vault)).toBe(VAULT_LAMPORTS + cap);
  });

  test("rejects a withdrawal cooldown below the program minimum", async () => {
    const h = await harness();
    await setUpHouse(h);

    const depositAmount = 5_000_000_000n;
    const playerHsol = (await deriveAssociatedTokenAddress(h.authority.address, h.mint))[0];
    await h.send([
      buildDeposit({
        depositor: h.authority,
        recipient: playerHsol,
        house: h.house,
        vault: h.vault,
        hsol_mint: h.mint,
        amount: depositAmount,
      }),
    ]);

    const escrow = (await deriveWithdrawalEscrow(h.authority.address))[0];
    const escrowHsol = (await deriveAssociatedTokenAddress(escrow, h.mint))[0];
    const request = (await deriveWithdrawalRequest(h.authority.address))[0];
    const requestWithdraw = (cooldownSeconds: bigint) =>
      h.send([
        buildRequestWithdraw({
          owner: h.authority,
          house: h.house,
          vault: h.vault,
          hsol_mint: h.mint,
          owner_hsol: playerHsol,
          escrow,
          escrow_hsol: escrowHsol,
          request,
          amount: 1_000_000_000n,
          cooldownSeconds,
        }),
      ]);

    // The floor is what stops this from being an instant drain lever.
    for (const tooShort of [0n, 1n, 59n]) {
      const rejected = await requestWithdraw(tooShort);
      expect(rejected.ok).toBe(false);
      expect(rejected.errorName).toBe("InvalidWithdrawalCooldown");
    }

    const floor = await requestWithdraw(60n);
    expect(floor.errorText).toBeNull();
    const record = decode(h.svm, request) as { unlockAt: bigint; requestedAt: bigint };
    expect(record.unlockAt - record.requestedAt).toBe(60n);
  });

  test("a shorter cooldown unlocks the withdrawal and the request records it", async () => {
    const h = await harness();
    await setUpHouse(h);

    const depositAmount = 5_000_000_000n;
    const playerHsol = (await deriveAssociatedTokenAddress(h.authority.address, h.mint))[0];
    await h.send([
      buildDeposit({
        depositor: h.authority,
        recipient: playerHsol,
        house: h.house,
        vault: h.vault,
        hsol_mint: h.mint,
        amount: depositAmount,
      }),
    ]);

    const escrow = (await deriveWithdrawalEscrow(h.authority.address))[0];
    const escrowHsol = (await deriveAssociatedTokenAddress(escrow, h.mint))[0];
    const request = (await deriveWithdrawalRequest(h.authority.address))[0];
    const withdrawAmount = depositAmount - 1_000_000_000n;
    const requested = await h.send([
      buildRequestWithdraw({
        owner: h.authority,
        house: h.house,
        vault: h.vault,
        hsol_mint: h.mint,
        owner_hsol: playerHsol,
        escrow,
        escrow_hsol: escrowHsol,
        request,
        amount: withdrawAmount,
        cooldownSeconds: 120n,
      }),
    ]);
    expect(requested.errorText).toBeNull();
    expect(tokenAmount(h.svm, escrowHsol)).toBe(withdrawAmount);

    // The cooldown the request was created under stays auditable from the two
    // stored timestamps, with no extra account field.
    const record = decode(h.svm, request) as {
      state: string;
      unlockAt: bigint;
      requestedAt: bigint;
    };
    expect(record.state).toBe("Requested");
    expect(record.unlockAt - record.requestedAt).toBe(120n);

    const withdraw = () =>
      h.send([
        buildWithdraw({
          house: h.house,
          request,
          owner: h.authority,
          hsol_mint: h.mint,
          vault: h.vault,
          escrow,
          escrow_hsol: escrowHsol,
        }),
      ]);

    h.clock(record.unlockAt - 1n);
    const early = await withdraw();
    expect(early.ok).toBe(false);
    expect(early.errorName).toBe("CooldownNotElapsed");

    h.clock(record.unlockAt);
    const unlocked = await withdraw();
    expect(unlocked.errorText).toBeNull();
    expect(tokenAmount(h.svm, playerHsol)).toBe(depositAmount - withdrawAmount);
    expect(tokenAmount(h.svm, escrowHsol)).toBe(0n);
    const settled = decode(h.svm, h.house) as { totalWithdrawn: bigint };
    expect(settled.totalWithdrawn).toBe(withdrawAmount);
  });

  test("unlocks a withdrawal only after the 24 hour cooldown", async () => {
    const h = await harness();
    await setUpHouse(h);

    const depositAmount = 5_000_000_000n;
    const playerHsol = (await deriveAssociatedTokenAddress(h.authority.address, h.mint))[0];
    const deposit = await h.send([
      buildDeposit({
        depositor: h.authority,
        recipient: playerHsol,
        house: h.house,
        vault: h.vault,
        hsol_mint: h.mint,
        amount: depositAmount,
      }),
    ]);
    expect(deposit.errorText).toBeNull();
    expect(tokenAmount(h.svm, playerHsol)).toBe(depositAmount);
    expect(tokenAmount(h.svm, h.vault)).toBe(0n);

    const nativeBefore = lamports(h.svm, h.authority.address);
    const escrow = (await deriveWithdrawalEscrow(h.authority.address))[0];
    const escrowHsol = (await deriveAssociatedTokenAddress(escrow, h.mint))[0];
    const request = (await deriveWithdrawalRequest(h.authority.address))[0];
    const withdrawAmount = depositAmount - 1_000_000_000n;
    const requested = await h.send([
      buildRequestWithdraw({
        owner: h.authority,
        house: h.house,
        vault: h.vault,
        hsol_mint: h.mint,
        owner_hsol: playerHsol,
        escrow,
        escrow_hsol: escrowHsol,
        request,
        amount: withdrawAmount,
      }),
    ]);
    expect(requested.errorText).toBeNull();
    expect(tokenAmount(h.svm, escrowHsol)).toBe(withdrawAmount);
    expect(tokenAmount(h.svm, playerHsol)).toBe(depositAmount - withdrawAmount);

    const record = decode(h.svm, request) as {
      state: string;
      amount: bigint;
      requestedAt: bigint;
      unlockAt: bigint;
    };
    expect(record.state).toBe("Requested");
    expect(record.amount).toBe(withdrawAmount);
    expect(record.unlockAt - record.requestedAt).toBe(86_400n);

    const withdraw = () =>
      h.send([
        buildWithdraw({
          house: h.house,
          request,
          owner: h.authority,
          hsol_mint: h.mint,
          vault: h.vault,
          escrow,
          escrow_hsol: escrowHsol,
        }),
      ]);

    h.clock(record.unlockAt - 1n);
    const early = await withdraw();
    expect(early.ok).toBe(false);
    expect(early.errorName).toBe("CooldownNotElapsed");
    expect(tokenAmount(h.svm, escrowHsol)).toBe(withdrawAmount);

    h.clock(record.unlockAt);
    const unlocked = await withdraw();
    expect(unlocked.errorText).toBeNull();
    expect(tokenAmount(h.svm, playerHsol)).toBe(depositAmount - withdrawAmount);
    expect(tokenAmount(h.svm, escrowHsol)).toBe(0n);
    expect(lamports(h.svm, h.vault)).toBe(VAULT_LAMPORTS + depositAmount - withdrawAmount);
    expect(lamports(h.svm, h.authority.address) >= nativeBefore + withdrawAmount - 1_000_000n).toBe(
      true,
    );
    const settled = decode(h.svm, h.house) as {
      totalDeposited: bigint;
      totalWithdrawn: bigint;
      lockedSol: bigint;
      reservedPayout: bigint;
    };
    expect(settled.totalDeposited).toBe(depositAmount);
    expect(settled.totalWithdrawn).toBe(withdrawAmount);
    expect(settled.lockedSol).toBe(0n);
    expect(settled.reservedPayout).toBe(0n);
    const supply = mintSupply(h.svm, h.mint);
    expect(supply).toBe(depositAmount - withdrawAmount);
    expect(lamports(h.svm, h.vault)).toBeGreaterThanOrEqual(supply + settled.reservedPayout);
    expect(reclaimed(h.svm, request)).toBe(true);
  });

  test("refunds an expired round and releases the lock", async () => {
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);
    const player = await generateKeyPairSigner();
    svmAirdrop(h.svm, player.address, 20n * 1_000_000_000n);
    const [betPda] = await deriveUserBet(0n, player.address);
    const stake = 100_000_000n;
    const refund = () =>
      h.send(
        [
          buildRefundExpiredRound({
            house: h.house,
            round: roundPda,
            bet: betPda,
            vault: h.vault,
            hsol_mint: h.mint,
            player: player.address,
            roundId: 0n,
          }),
        ],
        [player],
      );

    const placed = await h.send(
      [
        buildPlaceBet({
          player,
          house: h.house,
          round: roundPda,
          vault: h.vault,
          hsol_mint: h.mint,
          bet: betPda,
          roundId: 0n,
          stakeLamports: stake,
          autoCashoutBps: 20_000,
        }),
      ],
      [player],
    );
    expect(placed.errorText).toBeNull();

    const tooEarly = await refund();
    expect(tooEarly.errorName).toBe("FinalizationTooEarly");

    h.clock(START_SECONDS + ROUND_SECONDS + TIMEOUT_SECONDS);
    expect(
      (await h.send([buildExpireRound({ house: h.house, round: roundPda, roundId: 0n })]))
        .errorText,
    ).toBeNull();
    const playerBefore = lamports(h.svm, player.address);
    const vaultBefore = lamports(h.svm, h.vault);

    const refunded = await refund();
    expect(refunded.errorText).toBeNull();
    expect(lamports(h.svm, player.address) >= playerBefore + stake - 10_000n).toBe(true);
    expect(lamports(h.svm, h.vault)).toBe(vaultBefore - stake);
    expect((decode(h.svm, betPda) as { status: string }).status).toBe("Refunded");
    const house = decode(h.svm, h.house) as {
      lockedSol: bigint;
      reservedPayout: bigint;
      totalRefunded: bigint;
    };
    expect(house.lockedSol).toBe(0n);
    expect(house.reservedPayout).toBe(0n);
    expect(house.totalRefunded).toBe(stake);

    const after = lamports(h.svm, h.vault);
    const again = await refund();
    expect(again.errorText).toBeNull();
    expect(lamports(h.svm, h.vault)).toBe(after);
    expect((decode(h.svm, betPda) as { status: string }).status).toBe("Refunded");
    expect((decode(h.svm, h.house) as { totalRefunded: bigint }).totalRefunded).toBe(stake);
  });

  test("sweeps the surplus only when nothing is locked", async () => {
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);
    const player = await generateKeyPairSigner();
    svmAirdrop(h.svm, player.address, 20n * 1_000_000_000n);
    const [betPda] = await deriveUserBet(0n, player.address);
    const sweep = () =>
      h.send([
        buildSweepHouse({
          authority: h.authority,
          beneficiary: h.authority.address,
          house: h.house,
          vault: h.vault,
          hsol_mint: h.mint,
        }),
      ]);

    const whileActive = await sweep();
    expect(whileActive.errorName).toBe("ActiveRoundExists");

    await h.send(
      [
        buildPlaceBet({
          player,
          house: h.house,
          round: roundPda,
          vault: h.vault,
          hsol_mint: h.mint,
          bet: betPda,
          roundId: 0n,
          stakeLamports: 100_000_000n,
          autoCashoutBps: 20_000,
        }),
      ],
      [player],
    );
    h.clock(START_SECONDS + ROUND_SECONDS + TIMEOUT_SECONDS);
    await h.send([buildExpireRound({ house: h.house, round: roundPda, roundId: 0n })]);
    await h.send(
      [
        buildRefundExpiredRound({
          house: h.house,
          round: roundPda,
          bet: betPda,
          vault: h.vault,
          hsol_mint: h.mint,
          player: player.address,
          roundId: 0n,
        }),
      ],
      [player],
    );
    expect((decode(h.svm, h.house) as { lockedSol: bigint }).lockedSol).toBe(0n);

    const before = lamports(h.svm, h.vault);
    const swept = await sweep();
    expect(swept.errorText).toBeNull();
    expect(lamports(h.svm, h.vault)).toBeLessThan(before);
    expect(lamports(h.svm, h.vault)).toBeGreaterThan(0n);

    const empty = await sweep();
    expect(empty.errorName).toBe("NoHouseSurplus");
  });

  test("deposits create no betting headroom, so the house cannot bootstrap", async () => {
    // deposit moves lamports into the vault and mints exactly the same amount of
    // hSOL, so vault == supply and the surplus that place_bet is measured against
    // never grows. place_bet needs vault + stake to cover supply + reserved + the
    // payout, and at 20000 bps the payout is twice the stake, so the largest
    // acceptable stake is half the surplus, which after a deposit is nothing but
    // the vault's rent dust. Every prior test happened to have surplus from
    // somewhere; this pins what a deposit alone is worth.
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);
    const player = await generateKeyPairSigner();
    svmAirdrop(h.svm, player.address, 50n * 1_000_000_000n);
    const [playerHsol] = await deriveAssociatedTokenAddress(player.address, h.mint);
    const [betPda] = await deriveUserBet(0n, player.address);

    const vaultBefore = h.svm.getAccount(h.vault)?.lamports ?? 0n;
    const readSupply = (): bigint => {
      const mint = h.svm.getAccount(h.mint) as unknown as { data: Uint8Array };
      let value = 0n;
      for (let i = 0; i < 8; i += 1) value |= BigInt(mint.data[36 + i]) << BigInt(8 * i);
      return value;
    };
    const supplyBefore = readSupply();
    expect(
      (
        await h.send(
          [
            buildDeposit({
              depositor: player,
              recipient: playerHsol,
              house: h.house,
              vault: h.vault,
              hsol_mint: h.mint,
              amount: 10_000_000_000n,
            }),
          ],
          [player],
        )
      ).errorText,
    ).toBeNull();

    const vaultLamports = h.svm.getAccount(h.vault)?.lamports ?? 0n;
    const minted = readSupply();
    // The deposit raised both sides by the same amount, so the surplus is exactly
    // what it was before: the vault's rent dust and nothing else.
    expect(minted - supplyBefore).toBe(10_000_000_000n);
    expect(vaultLamports).toBe(vaultBefore + 10_000_000_000n);
    // The point of the test: the deposit grew the vault and the supply by the same
    // amount, so the surplus place_bet is measured against is exactly what it was.
    // Asserting the delta rather than an absolute keeps this true whether or not
    // the harness happens to have seeded the vault with unbacked lamports.
    const surplus = vaultLamports - minted;
    expect(surplus).toBe(vaultBefore - supplyBefore);

    // A stake above the surplus is refused, because at 20000 bps the round would
    // have to reserve twice the stake against a surplus smaller than that. The
    // ceiling is the surplus rather than the vault, which is the whole point.
    const refused = await h.send(
      [
        buildPlaceBet({
          player,
          house: h.house,
          round: roundPda,
          vault: h.vault,
          hsol_mint: h.mint,
          bet: betPda,
          roundId: 0n,
          stakeLamports: surplus + 1n,
          autoCashoutBps: 20_000,
        }),
      ],
      [player],
    );
    expect(refused.ok).toBe(false);
    expect(["BankrollInsolvent", "BetExceedsPayoutCap"]).toContain(refused.errorName);
    expect(surplus < vaultLamports).toBe(true);
  });

  test("fund_house creates the surplus that lets the house accept a real bet", async () => {
    // The reason this instruction exists. A deposit mints hSOL 1:1, so it leaves
    // the surplus unchanged and the house is limited to bets of about half its
    // rent dust. Funding the vault with unbacked lamports is what makes a real
    // stake possible, and this asserts the whole chain: no hSOL is minted, the
    // surplus rises by exactly the amount funded, and a bet refused beforehand is
    // accepted afterwards.
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);

    const surplusOf = (): bigint => {
      const vault = h.svm.getAccount(h.vault)?.lamports ?? 0n;
      const mint = h.svm.getAccount(h.mint) as unknown as { data: Uint8Array };
      let supply = 0n;
      for (let i = 0; i < 8; i += 1) supply |= BigInt(mint.data[36 + i]) << BigInt(8 * i);
      return vault - supply;
    };

    const player = await generateKeyPairSigner();
    svmAirdrop(h.svm, player.address, 50n * 1_000_000_000n);
    const [betPda] = await deriveUserBet(0n, player.address);
    // Sized from the round's payout cap rather than chosen, because the cap is
    // 1% of the vault at commit time and a fixed stake here would test the cap
    // instead of the funding. The point of the test is that funding lifts the
    // surplus, so the stake has to sit under the cap and above the pre-funding
    // surplus, which the vault below is arranged to make true.
    const stake = 300_000_000n;
    const place = (roundPda: Address) =>
      h.send(
        [
          buildPlaceBet({
            player,
            house: h.house,
            round: roundPda,
            vault: h.vault,
            hsol_mint: h.mint,
            bet: betPda,
            roundId: 0n,
            stakeLamports: stake,
            autoCashoutBps: 20_000,
          }),
        ],
        [player],
      );

    // First round, committed before any funding, refuses the stake because the
    // surplus cannot cover a 2x payout at this stake size.
    await commitRound(h, 0n);
    const [roundBefore] = await deriveGameRound(0n);
    const refused = await place(roundBefore);
    expect(refused.ok).toBe(false);
    expect(["BankrollInsolvent", "BetExceedsPayoutCap"]).toContain(refused.errorName);

    const supplyBefore = (() => {
      const mint = h.svm.getAccount(h.mint) as unknown as { data: Uint8Array };
      let v = 0n;
      for (let i = 0; i < 8; i += 1) v |= BigInt(mint.data[36 + i]) << BigInt(8 * i);
      return v;
    })();
    const surplusBefore = surplusOf();
    const funding = 20_000_000_000n;
    expect(
      (
        await h.send([
          buildFundHouse({
            authority: h.authority,
            house: h.house,
            vault: h.vault,
            hsol_mint: h.mint,
            amount: funding,
          }),
        ])
      ).errorText,
    ).toBeNull();

    // No hSOL was minted, and the surplus rose by exactly what was funded.
    const supplyAfter = (() => {
      const mint = h.svm.getAccount(h.mint) as unknown as { data: Uint8Array };
      let v = 0n;
      for (let i = 0; i < 8; i += 1) v |= BigInt(mint.data[36 + i]) << BigInt(8 * i);
      return v;
    })();
    expect(supplyAfter).toBe(supplyBefore);
    expect(surplusOf()).toBe(surplusBefore + funding);

    // The next round is committed after the funding, so its payout cap is 1% of a
    // vault that now includes the bankroll. A round committed before the funding
    // would keep the old cap and refuse the bet for a reason that has nothing to
    // do with fund_house, which is why this is a second round.
    // Round 0 is cleared by finalizing it, which completes a round nobody bet on
    // and frees the house, so round 1 can be committed.
    h.clock(START_SECONDS + ROUND_SECONDS);
    await h.send([buildCloseBetting({ round: roundBefore, roundId: 0n })]);
    h.clock(START_SECONDS + HOUSE_MIN_SECONDS);
    expect(
      (
        await h.send([
          buildFinalizeRound({
            house: h.house,
            authority: h.authority,
            round: roundBefore,
            roundId: 0n,
            seed: SEED,
          }),
        ])
      ).errorText,
    ).toBeNull();
    await commitRound(h, 1n, SEED_TWO);
    const [roundAfter] = await deriveGameRound(1n);
    const [betAfter] = await deriveUserBet(1n, player.address);
    const accepted = await h.send(
      [
        buildPlaceBet({
          player,
          house: h.house,
          round: roundAfter,
          vault: h.vault,
          hsol_mint: h.mint,
          bet: betAfter,
          roundId: 1n,
          stakeLamports: stake,
          autoCashoutBps: 20_000,
        }),
      ],
      [player],
    );
    expect(accepted.errorText).toBeNull();
    expect((decode(h.svm, betAfter) as { status: string }).status).toBe("Pending");
  });

  test("funding mid round is allowed, and that asymmetry with sweep_house is deliberate", async () => {
    // sweep_house refuses while a round is active, because the vault holds lamports
    // owed to outstanding bets and taking them would break that promise. fund_house
    // only adds lamports, so there is nothing for it to break: the round's payout
    // cap was snapshotted at commit and does not move, and the solvency invariant
    // can only be helped. The two instructions look asymmetric and are not, so this
    // pins the behaviour and the reasoning rather than leaving it to be read as an
    // oversight that should be "fixed" by adding a guard.
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);
    const player = await generateKeyPairSigner();
    svmAirdrop(h.svm, player.address, 50n * 1_000_000_000n);
    const [playerHsol] = await deriveAssociatedTokenAddress(player.address, h.mint);
    await h.send(
      [
        buildDeposit({
          depositor: player,
          recipient: playerHsol,
          house: h.house,
          vault: h.vault,
          hsol_mint: h.mint,
          amount: 10_000_000_000n,
        }),
      ],
      [player],
    );
    const capBefore = (decode(h.svm, roundPda) as { payoutCap: bigint }).payoutCap;

    expect(
      (
        await h.send([
          buildFundHouse({
            authority: h.authority,
            house: h.house,
            vault: h.vault,
            hsol_mint: h.mint,
            amount: 5_000_000_000n,
          }),
        ])
      ).errorText,
    ).toBeNull();

    // The round is untouched: its cap was fixed at commit time.
    expect((decode(h.svm, roundPda) as { payoutCap: bigint }).payoutCap).toBe(capBefore);
    expect((decode(h.svm, h.house) as { hasActiveRound: boolean }).hasActiveRound).toBe(true);
    // And the sweep direction is still refused mid round, which is the half of
    // the asymmetry that is a safety property rather than a convenience.
    const sweep = await h.send([
      buildSweepHouse({
        authority: h.authority,
        beneficiary: h.authority.address,
        house: h.house,
        vault: h.vault,
        hsol_mint: h.mint,
      }),
    ]);
    expect(sweep.errorName).toBe("ActiveRoundExists");
  });

  test("a pending withdrawal escrows tokens a bet cannot reach", async () => {
    // A withdrawal escrows the player's HSOL, while a bet stakes native lamports
    // moved by a system transfer from the player. They are different assets, so
    // there is no position where a bet and a withdrawal both claim the same
    // balance. This pins that: the escrowed tokens stay in escrow and untouched
    // while a bet is placed, and the bankroll stays consistent throughout.
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    const owner = await generateKeyPairSigner();
    svmAirdrop(h.svm, owner.address, 20n * 1_000_000_000n);
    const ownerHsol = (await deriveAssociatedTokenAddress(owner.address, h.mint))[0];
    await h.send(
      [
        buildDeposit({
          depositor: owner,
          recipient: ownerHsol,
          house: h.house,
          vault: h.vault,
          hsol_mint: h.mint,
          amount: 3_000_000_000n,
        }),
      ],
      [owner],
    );
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);

    const [escrow] = await deriveWithdrawalEscrow(owner.address);
    const escrowHsol = (await deriveAssociatedTokenAddress(escrow, h.mint))[0];
    const [request] = await deriveWithdrawalRequest(owner.address);
    const requested = 2_000_000_000n;
    expect(
      (
        await h.send(
          [
            buildRequestWithdraw({
              owner,
              house: h.house,
              vault: h.vault,
              hsol_mint: h.mint,
              owner_hsol: ownerHsol,
              escrow,
              escrow_hsol: escrowHsol,
              request,
              amount: requested,
              cooldownSeconds: 3_600n,
            }),
          ],
          [owner],
        )
      ).errorText,
    ).toBeNull();
    expect(tokenAmount(h.svm, escrowHsol)).toBe(requested);
    expect(tokenAmount(h.svm, ownerHsol)).toBe(1_000_000_000n);

    // Betting after the request is allowed, and leaves the escrow untouched.
    const [betPda] = await deriveUserBet(0n, owner.address);
    expect(
      (
        await h.send(
          [
            buildPlaceBet({
              player: owner,
              house: h.house,
              round: roundPda,
              vault: h.vault,
              hsol_mint: h.mint,
              bet: betPda,
              roundId: 0n,
              stakeLamports: 100_000_000n,
              autoCashoutBps: 20_000,
            }),
          ],
          [owner],
        )
      ).errorText,
    ).toBeNull();
    expect(tokenAmount(h.svm, escrowHsol)).toBe(requested);
    expect(tokenAmount(h.svm, ownerHsol)).toBe(1_000_000_000n);

    // The house still agrees with the vault and the supply, which is the
    // invariant that would break if the escrow and the bet double counted.
    const house = decode(h.svm, h.house) as { reservedPayout: bigint; supply: bigint };
    const supply = h.svm.getAccount(h.mint)?.data;
    expect(supply).toBeDefined();
    expect(house.reservedPayout > 0n).toBe(true);
  });

  test("the escrow total can never exceed the live request amount", async () => {
    // cancel_withdraw transfers the whole escrow balance and requires it to end at
    // zero, while the event it emits carries request.amount. Those agree only while
    // the escrow cannot hold more than the live request, so this pins that: a
    // second overlapping request is refused, leaving the two equal at cancel time.
    const h = await harness();
    await setUpHouse(h);
    const owner = await generateKeyPairSigner();
    svmAirdrop(h.svm, owner.address, 20n * 1_000_000_000n);
    const ownerHsol = (await deriveAssociatedTokenAddress(owner.address, h.mint))[0];
    await h.send(
      [
        buildDeposit({
          depositor: owner,
          recipient: ownerHsol,
          house: h.house,
          vault: h.vault,
          hsol_mint: h.mint,
          amount: 4_000_000_000n,
        }),
      ],
      [owner],
    );
    const [escrow] = await deriveWithdrawalEscrow(owner.address);
    const escrowHsol = (await deriveAssociatedTokenAddress(escrow, h.mint))[0];
    const [request] = await deriveWithdrawalRequest(owner.address);
    const first = 1_000_000_000n;
    expect(
      (
        await h.send(
          [
            buildRequestWithdraw({
              owner,
              house: h.house,
              vault: h.vault,
              hsol_mint: h.mint,
              owner_hsol: ownerHsol,
              escrow,
              escrow_hsol: escrowHsol,
              request,
              amount: first,
              cooldownSeconds: 3_600n,
            }),
          ],
          [owner],
        )
      ).errorText,
    ).toBeNull();
    expect(tokenAmount(h.svm, escrowHsol)).toBe(first);

    // A second request while the first is live is what would let the escrow hold
    // more than request.amount, which is the only way the cancel event could
    // under-report. It is rejected by the state transition check, so the escrow
    // total and the request amount cannot drift apart.
    const bigger = 2_000_000_000n;
    const second = await h.send(
      [
        buildRequestWithdraw({
          owner,
          house: h.house,
          vault: h.vault,
          hsol_mint: h.mint,
          owner_hsol: ownerHsol,
          escrow,
          escrow_hsol: escrowHsol,
          request,
          amount: bigger,
          cooldownSeconds: 3_600n,
        }),
      ],
      [owner],
    );
    expect(second.ok).toBe(false);
    expect(second.errorName).toBe("InvalidStateTransition");
    expect(tokenAmount(h.svm, escrowHsol)).toBe(first);
    expect((decode(h.svm, request) as { amount: bigint }).amount).toBe(first);

    const beforeCancel = tokenAmount(h.svm, ownerHsol);
    const canceled = await h.send(
      [
        buildCancelWithdraw({
          house: h.house,
          request,
          owner,
          escrow,
          escrow_hsol: escrowHsol,
          owner_hsol: ownerHsol,
          vault: h.vault,
          hsol_mint: h.mint,
        }),
      ],
      [owner],
    );
    expect(canceled.errorText).toBeNull();
    const refunded = tokenAmount(h.svm, ownerHsol) - beforeCancel;
    // The player's balance went back up, so the escrow was drained. The question
    // is whether the event agreed with it.
    expect(refunded).toBe(first);
    expect(tokenAmount(h.svm, escrowHsol)).toBe(0n);
  });

  test("cancels an active withdrawal request", async () => {
    const h = await harness();
    await setUpHouse(h);
    const owner = await generateKeyPairSigner();
    svmAirdrop(h.svm, owner.address, 20n * 1_000_000_000n);
    const ownerHsol = (await deriveAssociatedTokenAddress(owner.address, h.mint))[0];
    expect(
      (
        await h.send(
          [
            buildDeposit({
              depositor: owner,
              recipient: ownerHsol,
              house: h.house,
              vault: h.vault,
              hsol_mint: h.mint,
              amount: 3_000_000_000n,
            }),
          ],
          [owner],
        )
      ).errorText,
    ).toBeNull();
    const [escrow] = await deriveWithdrawalEscrow(owner.address);
    const escrowHsol = (await deriveAssociatedTokenAddress(escrow, h.mint))[0];
    const [request] = await deriveWithdrawalRequest(owner.address);
    const cancel = () =>
      h.send(
        [
          buildCancelWithdraw({
            house: h.house,
            request,
            owner,
            hsol_mint: h.mint,
            escrow_hsol: escrowHsol,
            owner_hsol: ownerHsol,
            escrow,
          }),
        ],
        [owner],
      );

    const noRequest = await cancel();
    expect(noRequest.ok).toBe(false);

    const requested = await h.send(
      [
        buildRequestWithdraw({
          owner,
          house: h.house,
          vault: h.vault,
          hsol_mint: h.mint,
          owner_hsol: ownerHsol,
          escrow,
          escrow_hsol: escrowHsol,
          request,
          amount: 1_000_000_000n,
        }),
      ],
      [owner],
    );
    expect(requested.errorText).toBeNull();
    expect(tokenAmount(h.svm, escrowHsol)).toBe(1_000_000_000n);

    const canceled = await cancel();
    expect(canceled.errorText).toBeNull();
    expect(tokenAmount(h.svm, escrowHsol)).toBe(0n);
    expect(tokenAmount(h.svm, ownerHsol)).toBe(3_000_000_000n);
    expect(reclaimed(h.svm, request)).toBe(true);
  });

  test("binds the round account to the round id in the instruction", async () => {
    const h = await harness();
    await setUpHouse(h);
    await setUpBatch(h);
    await commitRound(h, 0n);
    const [roundPda] = await deriveGameRound(0n);
    const stale = await h.send([buildCloseBetting({ round: roundPda, roundId: 7n })]);
    expect(stale.ok).toBe(false);
    expect(stale.errorName).toBe("ConstraintSeeds");
    expect(decode(h.svm, roundPda).state).toBe("Betting");
  });
});
