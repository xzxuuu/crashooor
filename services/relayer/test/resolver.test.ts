import { describe, expect, test } from "bun:test";
import {
  deriveAssociatedTokenAddress,
  deriveGameRound,
  deriveHouseBankroll,
  deriveHouseBankrollVault,
  deriveHsolMint,
  deriveUserBet,
  deriveWithdrawalEscrow,
  deriveWithdrawalRequest,
  getInstruction,
  IDL,
  instructionDiscriminator,
  type Pda,
} from "@crashooor/chain";
import { WITHDRAWAL_COOLDOWN_SECONDS } from "@crashooor/protocol";
import type { Instruction } from "@solana/kit";
import { type BuildTransactionInput, Relayer, type SolanaRpcPort } from "../src";
import { JOB_ACTIONS, type JobAction, type JobRecord, JobStore } from "../src/jobs";
import {
  ChainInstructionResolver,
  DEFAULT_COMPUTE_UNIT_LIMITS,
  JOB_SIGNER_POLICY,
  PlayerSignerMismatchError,
  type PlayerSignerProvider,
  PlayerSignerUnavailableError,
  ResolverPayloadError,
  UnavailablePlayerSignerProvider,
} from "../src/resolver";

const AUTHORITY_ADDRESS = "CAsUb3Wt8Hxm1mnzuTkzH7M1KPmtJheEHYB7oGJkvJUo";
const PLAYER = "C8cGhS5iox7HAGMQFjcw4zMeD8xY1w7Us3qKh9rGkief";
const OTHER_PLAYER = "BZn6YL4Xc3ES82KfwnuRic1F1AyZQNHHFWcnpoEMuK95";
const FEE_PAYER = "7hCuZjCwn7VFrq1qG847TbiSwhgCvPaEGLzvjxwePccH";
const AUTHORITY = {
  address: AUTHORITY_ADDRESS,
  signBytes: async () => new Uint8Array(64),
} as never;

function fakeSigner(address: string) {
  return { address, signBytes: async () => new Uint8Array(64) } as never;
}

function job(overrides: Partial<JobRecord> & Pick<JobRecord, "action">): JobRecord {
  return {
    idempotencyKey: "key",
    action: overrides.action,
    roundId: overrides.roundId ?? null,
    player: overrides.player ?? null,
    payload: overrides.payload ?? {},
    status: "processing",
    attempts: 1,
    nextAttemptAt: 0,
    signature: null,
    blockhash: null,
    lastValidBlockHeight: null,
    signedTransaction: null,
    observedSlot: null,
    confirmationStatus: null,
    errorCode: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

function resolver(playerSigners: PlayerSignerProvider = new UnavailablePlayerSignerProvider()) {
  return new ChainInstructionResolver({ authority: AUTHORITY, playerSigners });
}

const availablePlayer: PlayerSignerProvider = {
  signerFor: async (_job, player) => fakeSigner(player),
};

function accounts(instruction: Instruction): string[] {
  return (instruction.accounts ?? []).map((account) => String(account.address));
}

function signerAddresses(instruction: Instruction): string[] {
  return (instruction.accounts ?? [])
    .map((account) => (account as unknown as { signer?: { address: string } }).signer?.address)
    .filter((value): value is string => typeof value === "string");
}

const HEX32 = "11".repeat(32);

describe("chain instruction resolver", () => {
  test("every job action resolves to a canonical program instruction", async () => {
    const payloads: Record<JobAction, () => JobRecord> = {
      initialize_seed_batch: () =>
        job({
          action: "initialize_seed_batch",
          payload: { root: HEX32, startIndex: 0, leafCount: 16, depth: 4 },
        }),
      commit_game_round: () =>
        job({
          action: "commit_game_round",
          roundId: "5",
          payload: {
            seedCommitment: HEX32,
            merkleSiblings: [HEX32, HEX32],
            bettingDurationSeconds: 30,
          },
        }),
      close_betting: () => job({ action: "close_betting", roundId: "5" }),
      finalize_round: () =>
        job({ action: "finalize_round", roundId: "5", payload: { seed: HEX32 } }),
      place_bet: () =>
        job({
          action: "place_bet",
          roundId: "5",
          player: PLAYER,
          payload: { amount: 1_000, autoCashoutBps: 20_000 },
        }),
      settle_cashout: () => job({ action: "settle_cashout", roundId: "5", player: PLAYER }),
      expire_round: () => job({ action: "expire_round", roundId: "5" }),
      complete_round: () => job({ action: "complete_round", roundId: "5" }),
      refund_expired_round: () =>
        job({ action: "refund_expired_round", roundId: "5", player: PLAYER }),
      deposit: () => job({ action: "deposit", player: PLAYER, payload: { amount: 1_000 } }),
      request_withdraw: () =>
        job({ action: "request_withdraw", player: PLAYER, payload: { amount: 1_000 } }),
      cancel_withdraw: () => job({ action: "cancel_withdraw", player: PLAYER }),
      withdraw: () => job({ action: "withdraw", player: PLAYER }),
    };
    const chainResolver = resolver(availablePlayer);
    for (const action of JOB_ACTIONS) {
      const built = await chainResolver.resolve(payloads[action]());
      expect(built.instructions).toHaveLength(1);
      const instruction = built.instructions[0];
      expect(String(instruction.programAddress)).toBe(IDL.address);
      expect(Array.from(instruction.data ?? []).slice(0, 8)).toEqual(
        Array.from(instructionDiscriminator(action)),
      );
      expect(accounts(instruction)).toHaveLength(getInstruction(action).accounts.length);
      expect(built.feePayer).toBe(AUTHORITY);
      expect(built.signers).toContain(AUTHORITY);
      expect(built.computeUnitLimit).toBe(DEFAULT_COMPUTE_UNIT_LIMITS[action]);
    }
  });

  test("request_withdraw encodes the full 24h cooldown when the job does not set one", async () => {
    // The cooldown is a per request argument now. A relayed job that does not
    // specify one must still get the protocol default, and the encoded trailing
    // u64 must be 86400, not zero: zero would be rejected on chain as below the
    // program minimum.
    const built = await resolver(availablePlayer).resolve(
      job({ action: "request_withdraw", player: PLAYER, payload: { amount: 1_000 } }),
    );
    const data = Array.from(built.instructions[0].data ?? []);
    const args = new DataView(Uint8Array.from(data.slice(8)).buffer);
    const amount = args.getBigUint64(0, true);
    const cooldown = args.getBigUint64(8, true);
    expect(amount).toBe(1_000n);
    expect(cooldown).toBe(BigInt(WITHDRAWAL_COOLDOWN_SECONDS));
    expect(cooldown).toBe(86_400n);
  });

  test("authority-signed actions sign with the authority and never a player", async () => {
    const chainResolver = resolver(availablePlayer);
    for (const action of [
      "initialize_seed_batch",
      "commit_game_round",
      "finalize_round",
    ] as const) {
      const record =
        action === "initialize_seed_batch"
          ? job({ action, payload: { root: HEX32, startIndex: 0, leafCount: 8, depth: 3 } })
          : action === "commit_game_round"
            ? job({
                action,
                roundId: "2",
                payload: {
                  seedCommitment: HEX32,
                  merkleSiblings: [],
                  bettingDurationSeconds: 30,
                },
              })
            : job({ action, roundId: "2", payload: { seed: HEX32 } });
      const built = await chainResolver.resolve(record);
      const signers = signerAddresses(built.instructions[0]);
      expect(signers.length).toBeGreaterThan(0);
      for (const signer of signers) expect(signer).toBe(AUTHORITY_ADDRESS);
    }
  });

  test("permissionless actions require no protocol signature", async () => {
    const chainResolver = resolver(availablePlayer);
    for (const action of [
      "close_betting",
      "expire_round",
      "complete_round",
      "settle_cashout",
      "refund_expired_round",
    ] as const) {
      const record = job({
        action,
        roundId: "9",
        player: action === "settle_cashout" || action === "refund_expired_round" ? PLAYER : null,
      });
      const built = await chainResolver.resolve(record);
      expect(signerAddresses(built.instructions[0])).toEqual([]);
      expect(built.signers).toEqual([AUTHORITY]);
    }
  });

  test("player actions never fall back to the authority key", async () => {
    const chainResolver = resolver();
    for (const action of [
      "place_bet",
      "deposit",
      "request_withdraw",
      "cancel_withdraw",
      "withdraw",
    ] as const) {
      const record = job({
        action,
        roundId: "3",
        player: PLAYER,
        payload: action === "place_bet" ? { amount: 10, autoCashoutBps: 0 } : { amount: 10 },
      });
      await expect(chainResolver.resolve(record)).rejects.toBeInstanceOf(
        PlayerSignerUnavailableError,
      );
    }
  });

  test("player actions sign with the supplied player signer", async () => {
    const chainResolver = resolver(availablePlayer);
    const built = await chainResolver.resolve(
      job({
        action: "place_bet",
        roundId: "3",
        player: PLAYER,
        payload: { amount: 10, autoCashoutBps: 0 },
      }),
    );
    expect(signerAddresses(built.instructions[0])).toEqual([PLAYER]);
    expect(built.signers).toEqual([AUTHORITY, built.signers[1]]);
    const accountList = accounts(built.instructions[0]);
    expect(accountList).toContain(String((await deriveUserBet(3n, PLAYER))[0]));
    expect(accountList).toContain(String((await deriveGameRound(3n))[0]));
  });

  test("rejects a player signer that does not match the job player", async () => {
    const mismatched: PlayerSignerProvider = {
      signerFor: async () => fakeSigner(OTHER_PLAYER),
    };
    const chainResolver = resolver(mismatched);
    await expect(
      chainResolver.resolve(job({ action: "deposit", player: PLAYER, payload: { amount: 10 } })),
    ).rejects.toBeInstanceOf(PlayerSignerMismatchError);
  });

  test("derives withdrawal accounts from the owner", async () => {
    const chainResolver = resolver(availablePlayer);
    const mint = (await deriveHsolMint())[0];
    const request = await chainResolver.resolve(
      job({ action: "request_withdraw", player: PLAYER, payload: { amount: 5_000 } }),
    );
    const requestAccounts = accounts(request.instructions[0]);
    expect(requestAccounts).toContain(String((await deriveWithdrawalRequest(PLAYER))[0]));
    expect(requestAccounts).toContain(String((await deriveWithdrawalEscrow(PLAYER))[0]));
    expect(requestAccounts).toContain(
      String((await deriveAssociatedTokenAddress(PLAYER, mint))[0]),
    );
    expect(requestAccounts).toContain(
      String(
        (await deriveAssociatedTokenAddress((await deriveWithdrawalEscrow(PLAYER))[0], mint))[0],
      ),
    );

    const withdraw = await chainResolver.resolve(job({ action: "withdraw", player: PLAYER }));
    const withdrawAccounts = accounts(withdraw.instructions[0]);
    expect(withdrawAccounts).toContain(String((await deriveWithdrawalRequest(PLAYER))[0]));
    expect(withdrawAccounts).toContain(String((await deriveHouseBankroll())[0]));
    expect(withdrawAccounts).toContain(String((await deriveHouseBankrollVault())[0]));
  });

  test("rejects malformed payloads before any signing", async () => {
    const chainResolver = resolver(availablePlayer);
    const cases: Array<[string, JobRecord]> = [
      ["missing roundId", job({ action: "close_betting", payload: {} })],
      ["non numeric roundId", job({ action: "close_betting", payload: { roundId: "seven" } })],
      ["short seed", job({ action: "finalize_round", roundId: "1", payload: { seed: "aabb" } })],
      [
        "zero betting duration",
        job({
          action: "commit_game_round",
          roundId: "1",
          payload: { seedCommitment: HEX32, merkleSiblings: [], bettingDurationSeconds: 0 },
        }),
      ],
      [
        "proof depth overflow",
        job({
          action: "commit_game_round",
          roundId: "1",
          payload: {
            seedCommitment: HEX32,
            merkleSiblings: Array.from({ length: 25 }, () => HEX32),
            bettingDurationSeconds: 30,
          },
        }),
      ],
      [
        "seed batch depth out of range",
        job({
          action: "initialize_seed_batch",
          payload: { root: HEX32, startIndex: 0, leafCount: 4, depth: 0 },
        }),
      ],
      [
        "auto cashout below the floor",
        job({
          action: "place_bet",
          roundId: "1",
          player: PLAYER,
          payload: { amount: 10, autoCashoutBps: 9_999 },
        }),
      ],
      [
        "zero stake",
        job({
          action: "place_bet",
          roundId: "1",
          player: PLAYER,
          payload: { amount: 0, autoCashoutBps: 0 },
        }),
      ],
      [
        "amount above u64",
        job({ action: "deposit", player: PLAYER, payload: { amount: "18446744073709551616" } }),
      ],
      ["settle without player", job({ action: "settle_cashout", roundId: "1" })],
    ];
    for (const [label, record] of cases) {
      await expect(chainResolver.resolve(record)).rejects.toBeInstanceOf(ResolverPayloadError);
      void label;
    }
  });

  test("accepts base64 and byte array encodings for proofs", async () => {
    const chainResolver = resolver(availablePlayer);
    const bytes = new Uint8Array(32).fill(7);
    const hex = await chainResolver.resolve(
      job({
        action: "commit_game_round",
        roundId: "1",
        payload: {
          seedCommitment: Buffer.from(bytes).toString("base64"),
          merkleSiblings: [Array.from(bytes), bytes],
          bettingDurationSeconds: 30,
        },
      }),
    );
    const data = hex.instructions[0].data ?? new Uint8Array();
    expect(Array.from(data.slice(16, 48))).toEqual(Array.from(bytes));
    const arrayForm = await chainResolver.resolve(
      job({
        action: "finalize_round",
        roundId: "1",
        payload: { seed: Array.from(bytes) },
      }),
    );
    expect(Array.from((arrayForm.instructions[0].data ?? new Uint8Array()).slice(16, 48))).toEqual(
      Array.from(bytes),
    );
  });

  test("enforces the configured priority fee cap", async () => {
    const capped = new ChainInstructionResolver({
      authority: AUTHORITY,
      priorityFeeMicroLamports: 5_000n,
      priorityFeeCapMicroLamports: 1_000n,
    });
    await expect(capped.resolve(job({ action: "close_betting", roundId: "1" }))).rejects.toThrow(
      /priority fee exceeds configured cap/,
    );
  });

  test("uses a distinct fee payer when configured", async () => {
    const feePayer = fakeSigner(FEE_PAYER);
    const split = new ChainInstructionResolver({ authority: AUTHORITY, payer: feePayer });
    const built = await split.resolve(job({ action: "close_betting", roundId: "1" }));
    expect(built.feePayer).toBe(feePayer);
    expect(built.signers).toEqual([feePayer]);
  });

  test("signer policy covers every job action exactly once", () => {
    expect(Object.keys(JOB_SIGNER_POLICY).sort()).toEqual(JOB_ACTIONS.slice().sort());
    for (const action of JOB_ACTIONS) {
      expect(["authority", "permissionless", "player"]).toContain(JOB_SIGNER_POLICY[action]);
    }
  });

  test("rejects an unknown action without touching the chain", async () => {
    const chainResolver = resolver(availablePlayer);
    await expect(
      chainResolver.resolve(job({ action: "drain_vault" as unknown as JobAction })),
    ).rejects.toBeInstanceOf(ResolverPayloadError);
  });

  test("derive helpers stay aligned with the program seeds", async () => {
    const round: Pda = await deriveGameRound(11n);
    expect(round[1]).toBeGreaterThanOrEqual(0);
    expect(String((await deriveHouseBankroll())[0])).not.toBe(
      String((await deriveHouseBankrollVault())[0]),
    );
  });
});

describe("chain resolver integration", () => {
  test("drives a queued job to submitted through the submitter", async () => {
    const store = new JobStore();
    const built: BuildTransactionInput[] = [];
    const relayer = new Relayer({
      store,
      rpc: {
        getLatestBlockhash: async () => ({ blockhash: "hash", lastValidBlockHeight: 20n }),
        getBlockHeight: async () => 5n,
        getSlot: async () => 5n,
        getSignatureStatuses: async () => [],
        sendTransaction: async () => "sig",
        getTransaction: async () => null,
        getRecentPrioritizationFees: async () => [],
        getSignaturesForAddress: async () => [],
        getAccountInfo: async () => null,
      } as unknown as SolanaRpcPort,
      executor: {
        buildAndSign: async (input: BuildTransactionInput) => {
          built.push(input);
          return {
            transaction: "base64",
            signature: "sig",
            blockhash: "hash",
            lastValidBlockHeight: 20n,
          };
        },
      },
      resolver: resolver(availablePlayer),
    });
    const enqueued = store.enqueue({
      idempotencyKey: "close-5",
      action: "close_betting",
      roundId: 5n,
      payload: {},
    });
    const claimed = store.claimNext();
    if (!claimed) throw new Error("expected a claimable job");
    const result = await relayer.processJob(claimed);
    expect(result.idempotencyKey).toBe(enqueued.idempotencyKey);
    expect(result.status).toBe("submitted");
    expect(built).toHaveLength(1);
    expect(built[0].instructions).toHaveLength(1);
    expect(Array.from(built[0].instructions[0].data ?? []).slice(0, 8)).toEqual(
      Array.from(instructionDiscriminator("close_betting")),
    );
    store.close();
  });

  test("marks a job failed when the payload cannot be resolved", async () => {
    const store = new JobStore();
    const relayer = new Relayer({
      store,
      rpc: {} as unknown as SolanaRpcPort,
      executor: { buildAndSign: async () => Promise.reject(new Error("unused")) },
      resolver: resolver(availablePlayer),
    });
    store.enqueue({
      idempotencyKey: "bad-1",
      action: "finalize_round",
      roundId: 1n,
      payload: { seed: "not-hex" },
    });
    const claimed = store.claimNext();
    if (!claimed) throw new Error("expected a claimable job");
    const result = await relayer.processJob(claimed);
    expect(result.status).toBe("failed");
    expect(result.errorCode).toContain("relay payload rejected for finalize_round");
    store.close();
  });
});

describe("compute unit limits", () => {
  test("finalize_round has enough compute for the deepest proof the program allows", () => {
    // finalize_round verifies a Merkle proof, so its cost scales with the batch depth
    // and the depth is configurable. A limit tuned for shallow batches ran out of
    // compute on a depth ten reveal and failed on chain as ProgramFailedToComplete with
    // nothing in the logs to explain it, so every round expired unrevealed.
    expect(DEFAULT_COMPUTE_UNIT_LIMITS.finalize_round).toBe(1_400_000);
  });

  test("every limit is inside the range the runtime permits", () => {
    for (const [action, limit] of Object.entries(DEFAULT_COMPUTE_UNIT_LIMITS)) {
      expect(Number.isInteger(limit)).toBe(true);
      expect(limit).toBeGreaterThanOrEqual(1_000);
      expect(limit).toBeLessThanOrEqual(1_400_000);
      void action;
    }
  });
});
