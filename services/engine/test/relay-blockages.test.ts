import { describe, expect, test } from "bun:test";
import { relayBlockagesFrom } from "../src/observer-runtime";

/**
 * The engine hands a step to the relayer once and never hears back, so a step the relayer
 * rejected left the engine reporting nothing at all: healthy, unblocked, no round moving.
 * That is how a spent fee payer took the house down without a word, and it is why the
 * engine now asks the relayer what happened to the steps it sent.
 *
 * These pin the narrowness of that mapping, because the opposite failure is just as bad:
 * reporting every failed job as a current blockage would bury a real one under old news.
 */
const NEEDED = new Set([
  "commit_game_round:1196",
  "finalize_round:1195",
  "settle_cashout:1195:Burner",
]);

describe("relayer failures reported as blockages", () => {
  test("reports a step this engine asked for, with the round it was for", () => {
    const entries = relayBlockagesFrom(
      {
        recentFailures: [
          {
            idempotencyKey: "commit_game_round:1196",
            action: "commit_game_round",
            errorCode: '{"InstructionError":["0n",{"Custom":"1n"}]}',
          },
        ],
      },
      NEEDED,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].step).toBe("commit_game_round");
    expect(entries[0].roundId).toBe("1196");
    // The chain's own reason is carried through, so the operator is not left with a
    // generic complaint to go and decode.
    expect(entries[0].reason).toContain("Custom");
    expect(entries[0].reason).toContain("Nothing advances");
  });

  test("ignores a failure for a step this engine never sent", () => {
    // A user deposit failing is the relayer's business and not a reason to say the round
    // machinery is blocked.
    const entries = relayBlockagesFrom(
      {
        recentFailures: [
          { idempotencyKey: "bet:1196:Burner", action: "bet", errorCode: "boom" },
          { idempotencyKey: "withdraw:Burner", action: "request_withdraw", errorCode: "boom" },
        ],
      },
      NEEDED,
    );
    expect(entries).toEqual([]);
  });

  test("ignores a failure the engine no longer needs", () => {
    // Old news. Reporting it as current would bury a real blockage.
    const entries = relayBlockagesFrom(
      {
        recentFailures: [
          { idempotencyKey: "commit_game_round:12", action: "commit_game_round", errorCode: "x" },
        ],
      },
      NEEDED,
    );
    expect(entries).toEqual([]);
  });

  test("survives a relayer that reports nothing useful", () => {
    expect(relayBlockagesFrom({}, NEEDED)).toEqual([]);
    expect(relayBlockagesFrom({ recentFailures: [{}, { idempotencyKey: "x" }] }, NEEDED)).toEqual(
      [],
    );
  });

  test("reports a per player step without inventing a round it cannot parse", () => {
    const entries = relayBlockagesFrom(
      {
        recentFailures: [
          {
            idempotencyKey: "settle_cashout:1195:Burner",
            action: "settle_cashout",
            errorCode: "boom",
          },
        ],
      },
      NEEDED,
    );
    expect(entries).toHaveLength(1);
    // The key carries a player after the round, so there is no single round to name and
    // saying 1195 would be a guess about which part of the key was which.
    expect(entries[0].roundId).toBeNull();
  });
});
