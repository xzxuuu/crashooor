/**
 * Resolves a stranded round on a real cluster so the house vault is no longer
 * holding locked stake, then sweeps the surplus back to the authority.
 *
 * The devnet rehearsal left round 0 in Betting with an expired window. That
 * blocks sweep_house, which refuses to run while a round is active, so the
 * deposited hSOL backing is stuck until the round resolves.
 */
import { readFileSync } from "node:fs";
import {
  buildCloseBetting,
  buildCompleteRound,
  buildExpireRound,
  buildFinalizeRound,
  buildSweepHouse,
  type DecodedGameRound,
  type DecodedHouseBankroll,
  decodeKnownAccount,
  deriveGameRound,
  deriveHouseBankroll,
  deriveHouseBankrollVault,
  deriveHsolMint,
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

const DEFAULT_RPC = "https://api.devnet.solana.com";

async function chainUnixSeconds(rpc: ReturnType<typeof createSolanaRpc>): Promise<number> {
  const slot = (await rpc.getSlot().send()) as bigint;
  const time = (await rpc.getBlockTime(slot).send()) as unknown as number | null;
  return Number(time ?? 0);
}

export async function resolveRound(options: {
  rpcUrl: string;
  authorityPath: string;
  roundId: bigint;
  seed: Uint8Array;
  label: string;
}): Promise<{ steps: string[] }> {
  const rpc = createSolanaRpc(options.rpcUrl as `http://${string}`);
  const port = createKitRpcAdapter(options.rpcUrl);
  const executor = new KitTransactionExecutor(port);
  const authority: KeyPairSigner = await createKeyPairSignerFromBytes(
    new Uint8Array(JSON.parse(readFileSync(options.authorityPath, "utf8")) as number[]),
  );
  const steps: string[] = [];
  const [housePda] = await deriveHouseBankroll();
  const [vaultPda] = await deriveHouseBankrollVault();
  const [mintPda] = await deriveHsolMint();
  const [roundPda] = await deriveGameRound(options.roundId);

  const read = async (pda: string) => {
    const acc = await fetchEncodedAccount(rpc, address(pda), { commitment: "confirmed" });
    return acc.exists ? decodeKnownAccount(acc.data) : null;
  };
  const send = async (instructions: Instruction[], label: string): Promise<string> => {
    const built = await executor.buildAndSign({
      instructions,
      feePayer: authority,
      signers: [authority],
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
        `${label} rejected: ${error instanceof Error ? error.message : "unknown"}${
          Array.isArray(logs) && logs.length > 0 ? ` | ${logs.join(" ; ")}` : ""
        }`,
      );
    }
    for (let probe = 0; probe < 24; probe += 1) {
      await Bun.sleep(500);
      const [status] = await port.getSignatureStatuses([built.signature], true);
      if (status === null) continue;
      if (status.err) throw new Error(`${label} failed on chain: ${Bun.inspect(status.err)}`);
      steps.push(`${label}=${built.signature.slice(0, 12)}`);
      return built.signature;
    }
    throw new Error(`${label} never confirmed`);
  };

  let round = (await read(roundPda)) as DecodedGameRound | null;
  if (round === null)
    throw new Error(`round ${options.roundId} does not exist on ${options.label}`);
  let house = (await read(housePda)) as DecodedHouseBankroll;
  console.log(
    `resolve:round ${options.roundId} state=${round.state} houseActive=${house.hasActiveRound} lockedSol=${house.lockedSol}`,
  );

  if (round.state === "Betting") {
    const delay = Number(round.bettingEndsAt) - (await chainUnixSeconds(rpc));
    if (delay > 0) await Bun.sleep(delay * 1_000 + 1_500);
    await send([buildCloseBetting({ round: roundPda, roundId: options.roundId })], "close_betting");
    round = (await read(roundPda)) as DecodedGameRound;
    console.log(`resolve:after close_betting state=${round.state}`);
  }

  if (round.state === "AwaitingFinalization") {
    const delay = Number(round.minFinalizeAt) - (await chainUnixSeconds(rpc));
    if (delay > 0) await Bun.sleep(delay * 1_000 + 1_500);
    try {
      await send(
        [
          buildFinalizeRound({
            house: housePda,
            authority: authority.address,
            round: roundPda,
            roundId: options.roundId,
            seed: options.seed,
          }),
        ],
        "finalize_round",
      );
    } catch (error) {
      console.log(`resolve:finalize_round unavailable: ${(error as Error).message.slice(0, 160)}`);
      await send(
        [buildExpireRound({ house: housePda, round: roundPda, roundId: options.roundId })],
        "expire_round",
      );
    }
    round = (await read(roundPda)) as DecodedGameRound;
    console.log(`resolve:after finalize state=${round.state}`);
  }

  if (round.state === "Finalized") {
    await send(
      [
        buildCompleteRound({
          house: housePda,
          round: roundPda,
          roundId: options.roundId,
        }),
      ],
      "complete_round",
    );
    round = (await read(roundPda)) as DecodedGameRound;
    console.log(`resolve:after complete state=${round.state}`);
  }

  house = (await read(housePda)) as DecodedHouseBankroll;
  console.log(
    `resolve:house active=${house.hasActiveRound} lockedSol=${house.lockedSol} reservedPayout=${house.reservedPayout}`,
  );

  if (!house.hasActiveRound && house.lockedSol === 0n) {
    const before = await rpc.getBalance(authority.address).send();
    try {
      await send(
        [
          buildSweepHouse({
            house: housePda,
            authority: authority.address,
            beneficiary: authority.address,
            vault: vaultPda,
            hsol_mint: mintPda,
            system_program: undefined as never,
          }),
        ],
        "sweep_house",
      );
    } catch (error) {
      console.log(`resolve:sweep_house: ${(error as Error).message.slice(0, 200)}`);
    }
    const after = await rpc.getBalance(authority.address).send();
    console.log(
      `resolve:sweep reclaimed ${(Number(after.value - before.value) / 1e9).toFixed(6)} SOL`,
    );
  } else {
    console.log("resolve:house still active, sweep_house is not permitted yet");
  }

  return { steps };
}

if (import.meta.main) {
  const rpcUrl = process.env.REHEARSAL_RPC_URL ?? DEFAULT_RPC;
  const authorityPath = process.env.REHEARSAL_AUTHORITY_KEYPAIR ?? process.env.LOCAL_KEYPAIR ?? "";
  if (!authorityPath) {
    console.error("REHEARSAL_AUTHORITY_KEYPAIR is required");
    process.exit(2);
  }
  const roundId = BigInt(process.env.RESOLVE_ROUND_ID ?? "0");
  const fill = Number(process.env.RESOLVE_SEED_BYTE ?? "0x5a");
  const seed = new Uint8Array(32).fill(fill);
  try {
    await resolveRound({
      rpcUrl,
      authorityPath,
      roundId,
      seed,
      label: process.env.REHEARSAL_LABEL ?? "devnet",
    });
  } catch (error) {
    console.error(`resolve:failed ${error instanceof Error ? error.message : "unknown"}`);
    process.exit(1);
  }
}
