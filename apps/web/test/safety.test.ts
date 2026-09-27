import { describe, expect, test } from "bun:test";
import { isReadOnlyStream } from "../src/lib/safety";

describe("frontend stream safety", () => {
  test("keeps demo and non-live streams read-only", () => {
    expect(isReadOnlyStream("demo", "demo-stream")).toBe(true);
    expect(isReadOnlyStream("demo", "production-stream")).toBe(true);
    expect(isReadOnlyStream("offline", null)).toBe(true);
    expect(isReadOnlyStream("live", null)).toBe(true);
  });

  test("allows actions only for a live non-demo stream", () => {
    expect(isReadOnlyStream("live", "production-stream")).toBe(false);
    expect(isReadOnlyStream("live", "demo-stream")).toBe(true);
  });
});
