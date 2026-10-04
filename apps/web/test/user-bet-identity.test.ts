import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { assertUserBetIdentity } from "../src/lib/solana/chain-reads";

/**
 * The bet account's address is derived from the round and the owner, so anything else in
 * the decoded contents means the account or the decoder is wrong.
 *
 * This guards a money read. A panel that shows the wrong bet tells a player their stake
 * vanished or that they won somebody else's, and the failure is silent because every field
 * looks like a plausible number. Failing loudly is the whole point.
 *
 * It is a pure function because the RPC client cannot be stubbed under this runner, so the
 * alternative was a guard with no test at all.
 */
const OWNER = "G7DwMQjaPJ7wgciBPiM18yrN6VYrHpoCHzdK8PjY4qwF";
const OTHER = "Bg5vVqx4gb17RFNpX71aEYXv4PaMSQyqUJh6eGr92Xa3";
const ROUND = 1178n;

const valid = {
  version: 1,
  roundId: ROUND,
  player: OWNER as Address,
};

describe("user bet identity", () => {
  test("accepts a bet that names this round and this owner", () => {
    expect(() => assertUserBetIdentity(valid, ROUND, OWNER)).not.toThrow();
  });

  test("refuses a bet recorded against another round", () => {
    // The address commits to the round, so a different one means the read is answering a
    // question nobody asked, and showing it would attribute one round's result to another.
    expect(() => assertUserBetIdentity({ ...valid, roundId: ROUND + 1n }, ROUND, OWNER)).toThrow(
      "User bet identity is invalid",
    );
  });

  test("refuses a bet belonging to another player", () => {
    expect(() =>
      assertUserBetIdentity({ ...valid, player: OTHER as Address }, ROUND, OWNER),
    ).toThrow("User bet identity is invalid");
  });

  test("refuses an unexpected layout version", () => {
    // A version this build does not know is a layout it may be misreading, so every other
    // field in it is suspect too.
    expect(() => assertUserBetIdentity({ ...valid, version: 2 }, ROUND, OWNER)).toThrow(
      "User bet identity is invalid",
    );
  });
});
