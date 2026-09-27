import { describe, expect, test } from "bun:test";
import { curveBps, curveMultiplier } from "../src";

describe("presentation curve", () => {
  test("is monotonic and starts at one", () => {
    expect(curveMultiplier(0)).toBe(1);
    expect(curveMultiplier(1_000)).toBeGreaterThan(curveMultiplier(500));
    expect(curveBps(0)).toBe(10_000n);
    expect(curveBps(100_000)).toBe(1_000_000n);
  });
});
