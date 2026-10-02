#!/usr/bin/env bun
/**
 * Refuses a commit that would add a Solana keypair to the repository.
 *
 * .gitignore cannot carry this on its own: it matches names, and a keypair is
 * just a 64 element JSON array of integers under any name at all. A throwaway
 * keypair written to the repo root as `upg.json` or `wallet.json` is trackable
 * by default, and `git add -A` would commit it.
 *
 * The shape is unambiguous in practice: a real keypair is exactly 64 integers in
 * [0, 255] and nothing else. Checking content rather than filename means a
 * misnamed keypair is still caught, and a legitimate JSON file is not.
 */
import { readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { join, relative } from "node:path";

const KEYPAIR_BYTE_COUNT = 64;
const REPO_ROOT = join(import.meta.dir, "..");
const SKIP_DIRECTORIES = new Set([".git", "node_modules", "target", ".next", "dist", "coverage"]);

/** True when the parsed JSON is exactly a 64 byte keypair. */
export function isKeypairShape(contents: string): boolean {
  const trimmed = contents.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed) || parsed.length !== KEYPAIR_BYTE_COUNT) return false;
  return parsed.every(
    (value) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255,
  );
}

function walk(directory: string, found: string[] = []): string[] {
  for (const entry of readdirSync(directory)) {
    if (SKIP_DIRECTORIES.has(entry)) continue;
    const path = join(directory, entry);
    // A file can disappear between listing the directory and looking at it. Anything
    // that writes while being read does this, and a browser profile in the working
    // tree is enough to make it happen on demand. Treating that as fatal turned a
    // passing scan into a crash with no finding, which trains people to ignore the
    // one check standing between them and a committed secret.
    let stats: Stats | undefined;
    try {
      stats = statSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (stats.isDirectory()) {
      walk(path, found);
    } else if (entry.endsWith(".json")) {
      found.push(path);
    }
  }
  return found;
}

function main(): void {
  // Only the repository's own json files, and only ones git would actually add.
  const tracked = new Set(
    new TextDecoder()
      .decode(
        // Bun exposes git's file list cheaply enough via the index.
        new Uint8Array(Bun.spawnSync({ cmd: ["git", "ls-files"] }).stdout as Uint8Array),
      )
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  );

  const offenders: string[] = [];
  for (const path of walk(REPO_ROOT)) {
    const rel = relative(REPO_ROOT, path);
    if (!tracked.has(rel)) continue;
    if (isKeypairShape(readFileSync(path, "utf8"))) offenders.push(rel);
  }

  if (offenders.length > 0) {
    console.error("refusing to commit: these files look like Solana keypairs");
    for (const path of offenders) console.error(`  ${path}`);
    console.error(
      "\nA keypair must never be committed. Move it outside the repository, or\nname it *-keypair.json so .gitignore covers it, and unstage it with\n  git rm --cached <path>",
    );
    process.exit(1);
  }
  console.log("no keypairs in the tracked files");
}

if (import.meta.main) {
  main();
}
