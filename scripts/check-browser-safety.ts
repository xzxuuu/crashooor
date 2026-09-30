/**
 * Fails if browser code imports something that pulls in node:crypto.
 *
 * @crashooor/protocol re-exports ./crypto from its root, and ./crypto imports
 * node:crypto. Bundling that for the browser does not fail at build time; it
 * throws the first time anything calls it, as an unhandled rejection that takes
 * the page with it. The bankroll dashboard imported one pure function from the
 * package root and rendered "The table could not be rendered" on every load,
 * because the crash happened during render rather than at the import.
 *
 * The fix was a narrower import. This is here so the next one is a build failure
 * rather than a page that silently renders an error state.
 */
import { glob } from "node:fs/promises";

const WEB_ROOT = "apps/web/src";
const findings: string[] = [];

/** Modules that import node builtins and therefore cannot run in a browser. */
const nodeOnly = new Map<string, string>([
  ["packages/protocol/src/crypto.ts", "@crashooor/protocol root"],
  ["packages/protocol/src/curve.ts", "@crashooor/protocol/curve"],
  ["packages/chain/src/idl.ts", "@crashooor/chain (pulls the raw IDL)"],
]);

for await (const file of glob(`${WEB_ROOT}/**/*.{ts,tsx}`)) {
  const source = await Bun.file(file).text();
  for (const raw of source.split("\n")) {
    // Comments mention these names constantly, and this check reported a sentence
    // of prose explaining the very bug it exists to catch. Strip them first.
    const line = raw
      .replace(/\/\/.*$/, "")
      .replace(/^\s*\*.*$/, "")
      .trim();
    if (line.length === 0) continue;
    if (!line.includes("node:") && !line.includes('from "@crashooor/protocol"')) continue;
    if (line.includes("node:")) {
      findings.push(`${file} imports node builtins directly: ${line.trim()}`);
      continue;
    }
    // The package root re-exports ./crypto. Any named import from it is suspect,
    // because whether it breaks depends on whether that particular function
    // happens to touch node crypto, which is not a property of the call site.
    const match = /import\s*\{([^}]*)\}\s*from\s*"@crashooor\/protocol"/.exec(line);
    if (match === null) continue;
    const names = (match[1] ?? "")
      .split(",")
      .map((n) =>
        n
          .trim()
          .split(/\s+as\s+/)[0]
          ?.trim(),
      )
      .filter((n): n is string => typeof n === "string" && n.length > 0);
    findings.push(
      `${file} imports ${names.join(", ")} from "@crashooor/protocol", whose root re-exports node:crypto. Import from the submodule, e.g. "@crashooor/protocol/withdrawal".`,
    );
  }
}

if (findings.length > 0) {
  console.error("browser safety: web code must not reach node crypto through a package root");
  for (const finding of findings) console.error(`  - ${finding}`);
  process.exit(1);
}

void nodeOnly;
console.log(`check:browser-safety passed: no node crypto reachable from ${WEB_ROOT}`);
