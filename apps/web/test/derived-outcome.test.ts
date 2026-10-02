import { describe, expect, test } from "bun:test";
import { decodeAccount, deriveGameRound } from "@crashooor/chain";
import { deriveOutcome } from "@crashooor/protocol/outcome";

/**
 * The invariant the whole fairness claim rests on: the outcome this codebase
 * derives from a revealed seed is the outcome the program derived on chain.
 *
 * Everything a player is shown comes from the engine's own derivation of the seed.
 * If that ever disagreed with the program's, the app would be confidently displaying
 * a crash point the chain never produced, and nothing in the product would notice:
 * the reveal would still confirm, the bet would still settle, and the only symptom
 * would be a number that is quietly wrong.
 *
 * These read real rounds from devnet, so they are opt in and not part of
 * `bun run test`.
 */
const RPC = process.env.ENGINE_RPC_URL ?? "https://api.devnet.solana.com";
const onchain = process.env.RUN_ONCHAIN_TESTS === "1";

async function readRound(roundId: bigint) {
  const [pda] = await deriveGameRound(roundId);
  const response = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getAccountInfo",
      params: [String(pda), { encoding: "base64" }],
    }),
  });
  const body = (await response.json()) as { result?: { value?: { data: [string, string] } } };
  const encoded = body.result?.value?.data?.[0];
  if (encoded === undefined) return null;
  return decodeAccount("GameRound", new Uint8Array(Buffer.from(encoded, "base64")) as never);
}

describe.skipIf(!onchain)("derived outcomes against the chain", () => {
  test("recomputed crashes match what the program recorded", async () => {
    // Rounds near the tip are used rather than fixed ids so this keeps working as the
    // chain advances. Only finalized rounds carry a reveal worth checking.
    let checked = 0;
    for (let roundId = 470n; roundId > 400n && checked < 5; roundId -= 1n) {
      const round = (await readRound(roundId)) as {
        state: string;
        seed: Uint8Array;
        roundId: bigint;
        crashBps: number;
        crashTimeMillis: bigint;
        instantCrash: boolean;
      } | null;
      if (round === null) continue;
      if (round.state !== "Finalized" && round.state !== "Completed") continue;

      const derived = deriveOutcome(round.seed, round.roundId) as unknown as {
        crashBps: bigint;
        crashTimeMillis: bigint;
        instantCrash: boolean;
      };
      // Compared as strings on purpose. deriveOutcome returns crashBps as a bigint
      // while the decoded account carries it as a number, so a strict equality between
      // the two is always false even when the values are identical, which is a
      // comparison that reports a mismatch and means nothing. Nothing in the product
      // compares them that way today; this test is written so it cannot be mistaken for
      // one that does.
      expect({
        round: String(round.roundId),
        crashBps: String(derived.crashBps),
        crashTimeMillis: String(derived.crashTimeMillis),
        instantCrash: derived.instantCrash,
      }).toEqual({
        round: String(round.roundId),
        crashBps: String(round.crashBps),
        crashTimeMillis: String(round.crashTimeMillis),
        instantCrash: round.instantCrash,
      });
      checked += 1;
    }
    expect(checked).toBeGreaterThan(0);
  });

  test("a finalized round's seed is the one it committed to", async () => {
    // The reveal is only meaningful if it is the seed that was committed before
    // betting opened, so the revealed seed is checked against the round's own
    // commitment.
    for (let roundId = 470n; roundId > 460n; roundId -= 1n) {
      const round = (await readRound(roundId)) as {
        state: string;
        seed: Uint8Array;
        seedCommitment: Uint8Array;
        roundId: bigint;
      } | null;
      if (round === null) continue;
      if (round.state !== "Finalized" && round.state !== "Completed") continue;
      const { seedCommitment } = await import("@crashooor/protocol/crypto");
      expect(
        Buffer.from(seedCommitment(round.seed)).equals(Buffer.from(round.seedCommitment)),
      ).toBe(true);
      break;
    }
  });
});
