/**
 * Puts two different wallets into one round, so a round can be checked with more than one
 * bet in it.
 *
 * Every round driven so far has held at most one bet, so the code that folds several bets
 * into a round's totals has only ever run against a single bet. Two bets with different
 * stakes and different targets also produce the case one bet never can: the same outcome
 * pays one player and loses the other, which is what makes the reserved payout and the
 * per-bet settlement worth checking against the chain.
 *
 * Usage: bun scripts/multi-player-bet.ts <round id>
 *
 * Both wallets are topped up with hSOL first, because a bet is placed in hSOL and a fresh
 * wallet holds none.
 */
import { readFileSync } from "node:fs";
import {
  buildDeposit,
  buildPlaceBet,
  decodeKnownAccount,
  deriveAssociatedTokenAddress,
  deriveGameRound,
  deriveHouseBankroll,
  deriveHouseBankrollVault,
  deriveHsolMint,
  deriveUserBet,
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

const url = process.env.RPC ?? "https://api.devnet.solana.com";
const rpc = createKitRpcAdapter(url);
const executor = new KitTransactionExecutor(rpc);

const roundId = Number(process.argv[2]);
if (!Number.isInteger(roundId) || roundId <= 0) {
  throw new Error("usage: bun scripts/multi-player-bet.ts <round id>");
}

/** Two wallets that already hold devnet SOL, with stakes and targets that cannot both win. */
const PLAYERS: Array<{
  label: string;
  keypairPath: string;
  stakeLamports: bigint;
  autoCashoutBps: number;
}> = [
  {
    label: "player1",
    keypairPath: "runtime/browser-burner-keypair.json",
    stakeLamports: 10_000_000n,
    autoCashoutBps: 12_000,
  },
  {
    label: "player2",
    keypairPath: "runtime/player-fee-keypair.json",
    stakeLamports: 23_000_000n,
    autoCashoutBps: 30_000,
  },
];

async function send(instructions: Instruction[], signers: KeyPairSigner[], label: string) {
  const built = await executor.buildAndSign({ instructions, feePayer: signers[0], signers });
  const signature = await rpc.sendTransaction(built.transaction, {
    encoding: "base64",
    skipPreflight: false,
    preflightCommitment: "confirmed",
    maxRetries: 0,
  });
  console.log(`${label}: ${String(signature)}`);
  return String(signature);
}

type TokenAccountResponse = {
  result: {
    value: Array<{
      account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } };
    }>;
  };
};

/** Reads a wallet's hSOL balance, which is what it can actually bet. */
async function hsolBalance(owner: string, mint: string): Promise<bigint> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "getTokenAccountsByOwner",
    params: [owner, { mint }, { encoding: "jsonParsed" }],
  });
  const response = (await (
    await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body })
  ).json()) as TokenAccountResponse;
  let total = 0n;
  for (const entry of response.result.value) {
    total += BigInt(entry.account.data.parsed.info.tokenAmount.amount);
  }
  return total;
}

const [housePda] = await deriveHouseBankroll();
const [vaultPda] = await deriveHouseBankrollVault();
const [mintPda] = await deriveHsolMint();
const [roundPda] = await deriveGameRound(roundId);

// A bet is refused when its worst case payout, stake times target, is over the round's
// cap, and the cap is set when the round is committed from whatever surplus the house
// held at that moment. So the stakes are sized from the cap rather than fixed: a fixed
// stake that worked against a funded house is BetExceedsPayoutCap against a thin one,
// which says nothing about the thing this script is here to exercise.
const readRpc = createSolanaRpc(url as never);
const roundAccount = await fetchEncodedAccount(readRpc, address(roundPda), {
  commitment: "confirmed",
});
if (!roundAccount.exists) throw new Error(`round ${roundId} does not exist`);
const cap = (decodeKnownAccount(roundAccount.data) as unknown as { payoutCapLamports: bigint })
  .payoutCapLamports;
console.log(`round ${roundId} ${roundPda} payout cap ${cap} lamports`);

for (const player of PLAYERS) {
  const worstCase = (player.stakeLamports * BigInt(player.autoCashoutBps)) / 10_000n;
  if (worstCase > cap) {
    player.stakeLamports = (cap * 2n) / BigInt(player.autoCashoutBps);
    console.log(
      `  ${player.label} stake reduced to ${player.stakeLamports} so its worst case fits the cap`,
    );
  }
}

for (const config of PLAYERS) {
  const player = await createKeyPairSignerFromBytes(
    Uint8Array.from(JSON.parse(readFileSync(config.keypairPath, "utf8"))),
  );
  const [ata] = await deriveAssociatedTokenAddress(player.address, mintPda);
  const [betPda] = await deriveUserBet(roundId, player.address);

  const held = await hsolBalance(String(player.address), mintPda);
  const needed = config.stakeLamports + 1_000_000n;
  if (held < needed) {
    const topUp = needed - held;
    await send(
      [
        buildDeposit({
          depositor: player.address,
          recipient: ata,
          house: housePda,
          vault: vaultPda,
          hsol_mint: mintPda,
          amount: topUp,
        }),
      ],
      [player],
      `${config.label} deposit ${topUp}`,
    );
  } else {
    console.log(`${config.label} already holds ${held} hSOL base units, skipping the top-up`);
  }

  await send(
    [
      buildPlaceBet({
        player: player.address,
        house: housePda,
        round: roundPda,
        vault: vaultPda,
        hsol_mint: mintPda,
        bet: betPda,
        roundId,
        stakeLamports: config.stakeLamports,
        autoCashoutBps: config.autoCashoutBps,
      }),
    ],
    [player],
    `${config.label} bet ${config.stakeLamports} at ${config.autoCashoutBps} bps`,
  );

  console.log(`  ${config.label} ${String(player.address)} bet account ${betPda}`);
}

console.log(`two bets placed in round ${roundId}; check the engine and the round page totals`);
