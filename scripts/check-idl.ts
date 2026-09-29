#!/usr/bin/env bun
/**
 * Fails when the checked in IDL no longer matches the program source.
 *
 * The client encodes instructions from `packages/chain/idl/crash_bankroll.json`, so
 * a stale IDL does not fail loudly: the transaction still builds and is still
 * validly signed, the discriminator still matches, and the argument it sends is
 * simply the wrong one. `request_withdraw` gained `cooldown_seconds` while the
 * account layouts stayed byte identical, which is exactly the shape of change that
 * a mismatch hides, and a client built against the old IDL would keep sending the
 * old single argument and fail only once the new program was live.
 *
 * Anchor regenerates this file with `anchor build`, which is not part of `bun run
 * check` because it needs the Solana toolchain. This gate is the cheap version: it
 * reads the instruction entry points straight out of `lib.rs` and compares their
 * argument lists to the IDL. It does not reproduce Anchor's parsing, and it is not a
 * substitute for rebuilding before a deploy, but it catches a hand edited or
 * forgotten IDL at the point where a reviewer would otherwise not look.
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const libPath = join(repoRoot, "programs/crash-bankroll/src/lib.rs");
const idlPath = join(repoRoot, "packages/chain/idl/crash_bankroll.json");

type Idl = {
  instructions: { name: string; args: { name: string }[] }[];
  accounts: { name: string }[];
  events?: { name: string }[];
  errors: { code: number; name: string }[];
};

type Instruction = { name: string; args: string[] };

/**
 * Reads `pub fn name(ctx: Context<X>, arg: T, ...)` out of lib.rs.
 *
 * Anchor's entry points all take the context first, and the context type is what
 * separates the real entry points from the free functions in the same file. A
 * context type is a `Context<` followed by an identifier, which the argument
 * grammar below cannot produce, so matching it here is enough to tell them apart.
 */
function readProgramInstructions(source: string): Instruction[] {
  const found: Instruction[] = [];
  // `Context<X>` and `Context<'info, X>` are both emitted by Anchor depending on
  // version, so the lifetime is matched optionally rather than assumed away.
  const entry =
    /pub fn (\w+)\(\s*ctx: Context<\s*(?:'[a-z_]+\s*,\s*)?\w+\s*>\s*(?:,\s*([\s\S]*?))?\)\s*->\s*Result<[^>]*>\s*\{/g;
  for (const match of source.matchAll(entry)) {
    const [, name, tail] = match;
    if (tail === undefined) {
      found.push({ name, args: [] });
      continue;
    }
    // `arg: Type` pairs, keeping only the name. Splitting on the top level commas
    // matters because a type can itself be generic, e.g. `Vec<Pubkey>`.
    const args: string[] = [];
    let depth = 0;
    let current = "";
    for (const character of tail) {
      if (character === "<" || character === "(" || character === "[") depth += 1;
      if (character === ">" || character === ")" || character === "]") depth -= 1;
      if (character === "," && depth === 0) {
        args.push(current);
        current = "";
        continue;
      }
      current += character;
    }
    if (current.trim().length > 0) args.push(current);
    found.push({
      name,
      args: args.map((arg) => arg.split(":")[0].trim()),
    });
  }
  return found;
}

const source = await readFile(libPath, "utf8");

// The parser below is a regex, not an Anchor-aware one, and a regex can stop
// matching without ever failing loudly: it would then quietly compare a subset of
// the entry points and declare success. Counting every `pub fn` in lib.rs
// independently and requiring the parsed count to equal it turns that class of
// regression into an error. A `Context<'info, X>` arg, the syntax newer Anchor
// emits, is the concrete case that motivated this.
const pubFnCount = (source.match(/\bpub fn \w+/g) ?? []).length;
const idl = JSON.parse(await readFile(idlPath, "utf8")) as Idl;
const program = readProgramInstructions(source);

const problems: string[] = [];

if (program.length === 0) {
  throw new Error(`no instructions parsed out of ${libPath}; the parser needs updating`);
}
if (program.length !== pubFnCount) {
  throw new Error(
    `parsed ${program.length} entry points out of ${pubFnCount} pub fn in lib.rs. The parser has stopped matching something, so the IDL comparison below would be checking a subset and reporting success. Widen the Context pattern in this script rather than trusting the result.`,
  );
}

const idlInstructions = new Map(
  idl.instructions.map((ix) => [ix.name, ix.args.map((a) => a.name)]),
);

for (const { name, args } of program) {
  const idlArgs = idlInstructions.get(name);
  if (idlArgs === undefined) {
    problems.push(`${name} exists in lib.rs but not in the IDL`);
    continue;
  }
  if (idlArgs.join(",") !== args.join(",")) {
    problems.push(
      `${name} takes (${args.join(", ") || "no arguments"}) in lib.rs but the IDL says (${idlArgs.join(", ") || "no arguments"})`,
    );
  }
  idlInstructions.delete(name);
}
for (const [name] of idlInstructions) {
  problems.push(`${name} exists in the IDL but not in lib.rs`);
}

// Accounts and events are generated from the same `#[account]` and `#[event]` sets,
// so a mismatch there means the IDL was edited by hand or came from a different
// program. Both lists are read out of state.rs and events.rs rather than written
// down here, so adding an account does not make this gate itself go stale.
const accountStructs = [
  ...(await readFile(join(repoRoot, "programs/crash-bankroll/src/state.rs"), "utf8")).matchAll(
    /pub struct (\w+)\s*\{/g,
  ),
].map((m) => m[1]);
if (accountStructs.length === 0) {
  throw new Error(`no #[account] structs parsed out of state.rs; the parser needs updating`);
}
const idlAccounts = new Set(idl.accounts.map((a) => a.name));
for (const account of accountStructs) {
  if (!idlAccounts.has(account)) problems.push(`the IDL has no ${account} account`);
}
if (idlAccounts.size !== accountStructs.length) {
  problems.push(
    `the IDL declares ${idlAccounts.size} accounts but state.rs defines ${accountStructs.length}`,
  );
}

const eventsSource = await readFile(
  join(repoRoot, "programs/crash-bankroll/src/events.rs"),
  "utf8",
).catch(() => "");
const eventStructs = [...eventsSource.matchAll(/pub struct (\w+)\s*\{/g)].map((m) => m[1]);
if (eventStructs.length === 0) {
  throw new Error(`no event structs parsed out of events.rs; the parser needs updating`);
}
const idlEvents = new Set((idl.events ?? []).map((e) => e.name));
for (const event of eventStructs) {
  if (!idlEvents.has(event)) problems.push(`the IDL has no ${event} event`);
}
if (idlEvents.size !== eventStructs.length) {
  problems.push(
    `the IDL declares ${idlEvents.size} events but events.rs defines ${eventStructs.length}`,
  );
}

if (problems.length > 0) {
  console.error("IDL is out of date with programs/crash-bankroll/src/lib.rs:");
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error("\nRegenerate it with `anchor build` and commit the result.");
  process.exit(1);
}

console.log(
  `IDL matches lib.rs: ${program.length} instructions, ${idl.accounts.length} accounts, ${idl.events?.length ?? 0} events, ${idl.errors.length} errors`,
);
