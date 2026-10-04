import { describe, expect, test } from "bun:test";
import { resolve, sep } from "node:path";
import { outputArgument, startIndexArgument } from "../scripts/seed-utils";

/**
 * The engine, when it runs out of seed leaves, prints the exact command that recovers the
 * house and stops with a blockage until one is run. That makes this function part of the
 * recovery path rather than a convenience: an argument it refuses strands the house with
 * instructions that do not work.
 *
 * It already refused every absolute path, and the printed command is absolute, so the
 * documented recovery failed with "unsafe seed output directory" for an operator copying
 * the message exactly. Containment is the real requirement, and it is now enforced by
 * resolving the path rather than by pattern matching on its shape.
 */
const ROOT = resolve("/tmp/project");

describe("outputArgument", () => {
  test("accepts the absolute path the engine prints for recovery", () => {
    const output = outputArgument(["--output", `${ROOT}/seed-data/batch-0`], ROOT);
    expect(output).toBe(`${ROOT}/seed-data/batch-0`);
  });

  test("accepts a relative path inside the project", () => {
    expect(outputArgument(["--output", "seed-data/batch-0"], ROOT)).toBe(
      `${ROOT}${sep}seed-data${sep}batch-0`,
    );
  });

  test("defaults to the conventional batch directory", () => {
    expect(outputArgument([], ROOT)).toBe(`${ROOT}${sep}seed-data${sep}batch-0`);
  });

  test("refuses anything that would write outside the project", () => {
    // The guard exists so a mistyped flag cannot scatter seed files across the disk.
    for (const output of ["/tmp/elsewhere", "../../elsewhere", "/", ".", ""]) {
      expect(() => outputArgument(["--output", output], ROOT)).toThrow(
        "unsafe seed output directory",
      );
    }
  });

  test("refuses a traversal that walks out and back in", () => {
    // Resolving first is what makes this safe: the string contains the project name, so a
    // substring check on the raw path would wave it through.
    expect(() => outputArgument(["--output", `${ROOT}/../../project/seed-data`], ROOT)).toThrow(
      "unsafe seed output directory",
    );
  });

  test("refuses a sibling directory with the project as a prefix", () => {
    // /tmp/project-evil starts with /tmp/project as a string but is not inside it.
    expect(() => outputArgument(["--output", `${ROOT}-evil`], ROOT)).toThrow(
      "unsafe seed output directory",
    );
  });
});

describe("startIndexArgument", () => {
  test("reads the cursor the engine recovered from", () => {
    expect(startIndexArgument(["--start-index", "1166"])).toBe(1166);
  });

  test("refuses a negative or fractional index", () => {
    expect(() => startIndexArgument(["--start-index", "-1"])).toThrow();
    expect(() => startIndexArgument(["--start-index", "1.5"])).toThrow();
  });
});
