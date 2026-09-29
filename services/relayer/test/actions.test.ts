import { describe, expect, test } from "bun:test";
import { INSTRUCTION_NAMES } from "@crashooor/chain";
import { isJobAction, JOB_ACTIONS, type JobAction } from "../src/jobs";

// Authority-only admin levers that must never be relayed on a user's behalf:
// they either create the house or move its funds.
// Instructions an operator runs directly rather than through a job. The house
// funding ones are authority only: a relayer acting for a player must not be
// able to move the house's own bankroll in or out of the vault.
const RELAYER_EXCLUDED_INSTRUCTIONS = new Set([
  "initialize_house",
  "fund_house",
  "sweep_house",
  "set_withdrawal_cooldown",
]);

describe("relayer job actions", () => {
  test("covers every relayerable program instruction", () => {
    const expected = INSTRUCTION_NAMES.filter(
      (name) => !RELAYER_EXCLUDED_INSTRUCTIONS.has(name),
    ).sort();
    expect(JOB_ACTIONS.slice().sort()).toEqual(expected as JobAction[]);
  });

  test("has no duplicates", () => {
    expect(new Set(JOB_ACTIONS).size).toBe(JOB_ACTIONS.length);
  });

  test("narrows unknown action names", () => {
    for (const action of JOB_ACTIONS) {
      expect(isJobAction(action)).toBe(true);
    }
    for (const value of ["initialize_house", "sweep_house", "drain_vault", "", 7, null]) {
      expect(isJobAction(value)).toBe(false);
    }
  });
});
