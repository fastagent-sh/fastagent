/** CLI kernel — commands as data. */
import { Argument, Command, Help, InvalidArgumentError, Option } from "commander";
import { errorPrefix } from "./fail.ts";

/**
 * One positional argument, in commander syntax: `<name>` required, `[dir]` optional, `<names...>` one or more (the
 * command receives them as an array).
 */
interface ArgSpec {
  name: string;
  description: string;
  default?: string;
}

/** One flag, in the flag DSL: `--json`, or `--bind <addr>` for a value-taking flag. */
export interface FlagSpec {
  flags: string;
  description: string;
  repeatable?: boolean;
}

interface ExampleSpec {
  cmd: string;
  note?: string;
}

export interface CommandSpec {
  name: string;
  /** One line for the command list in the parent help. */
  summary: string;
  /** Longer description for the command's own help; defaults to `summary`. */
  description?: string;
  args?: ArgSpec[];
  flags?: FlagSpec[];
  /** Shown in an "Examples:" section of the command's help — clig: users reach for examples first. */
  examples?: ExampleSpec[];
  /** Narrative help (behavior, precedence rules, caveats) appended after the generated sections. */
  notes?: string;
  /** A group command (e.g. `deploy`) declares subcommands instead of `run`. */
  subcommands?: CommandSpec[];
  /** True for long-running server commands (`dev`, `start`) whose resources stay open after `run()` resolves. */
  keepAlive?: boolean;
  /**
   * The implementation: positional args in declaration order (an optional arg without a default is `undefined`), then
   * the parsed flags.
   */
  run?: (args: (string | string[] | undefined)[], flags: Record<string, unknown>) => Promise<void> | void;
}

export interface ProgramOptions {
  /** Printed by `-v`/`--version`. */
  version?: string;
  /** Top-level Examples — rendered by the same Help pipeline as every command's. */
  examples?: ExampleSpec[];
  /** Top-level closing prose (the docs link) — reflowed like any notes. */
  notes?: string;
  /** Fixed help width — a TEST seam. */
  helpWidth?: number;
  /** Force help colors on/off — a TEST seam. */
  colors?: boolean;
  out?: (chunk: string) => void;
  err?: (chunk: string) => void;
  exit?: (code: number) => never;
  /** Cleanup hook executed after a command's `run()` settles (e.g. closing idle HTTP keep-alive sockets). */
  afterRun?: (spec: CommandSpec) => Promise<void> | void;
}

// Help styling (clig: formatting with intention): section headings are BOLD, nothing in help is colored — the only
// color in the whole CLI is the red error prefix.
const title = (s: string): string => `\x1b[1m${s}\x1b[0m`; // bold — section headings

/** The spec behind each registered command — how the Help renderer reaches Examples/notes. */
const specOf = new WeakMap<Command, CommandSpec>();

export function buildProgram(specs: readonly CommandSpec[], options: ProgramOptions = {}): Command {
  const exit: (code: number) => never = options.exit ?? ((code) => process.exit(code));
  const program = new Command("fastagent");
  program.description("Serve a file-defined agent — SYSTEM.md, skills/, src/ — as a live service.");
  // The exit-code policy: commander throws only for parse-level events — help/version displays carry exitCode 0 (→
  // 0), everything else it rejects is a usage error (→ 2).
  program.exitOverride((err) => exit(err.exitCode === 0 ? 0 : 2));
  // commander reads a program option anywhere by default, a subcommand's values included: an `invoke --session <id>`
  // whose id begins with "-v" (base64url, 1 in 4096) printed the version and exited 0. Only before the subcommand.
  program.enablePositionalOptions();
  program.configureHelp({
    ...(options.helpWidth !== undefined ? { helpWidth: options.helpWidth } : {}),
    styleTitle: title,
    // ONE renderer for the whole page: commander's standard sections, then our Examples/notes.
    formatHelp: (cmd, helper) => Help.prototype.formatHelp.call(helper, cmd, helper) + extraSections(cmd, helper),
  });
  program.configureOutput({
    ...(options.out ? { writeOut: options.out } : {}),
    ...(options.err ? { writeErr: options.err } : {}),
    ...(options.colors !== undefined
      ? { getOutHasColors: () => options.colors as boolean, getErrHasColors: () => options.colors as boolean }
      : {}),
    // Every parse-level error carries the ONE unified prefix: bold-red `Error:` (plain when stderr has no colors).
    outputError: (str, write) => {
      write(str.startsWith("error:") ? `${errorPrefix(options.colors)}${str.slice("error:".length)}` : str);
    },
  });
  program.showSuggestionAfterError(); // "did you mean models?" — suggest only, never run it (clig on DWIM)
  program.showHelpAfterError("(run with --help for usage)");
  program.option("-C <dir>", "run as if fastagent was started in <dir>");
  if (options.version) program.version(options.version, "-v, --version", "print the fastagent version");
  if (options.examples || options.notes) {
    specOf.set(program, {
      name: "fastagent",
      summary: "",
      ...(options.examples === undefined ? {} : { examples: options.examples }),
      ...(options.notes === undefined ? {} : { notes: options.notes }),
    });
  }
  // Subcommands inherit exitOverride/output/suggestion settings at .command() time — register last.
  for (const spec of specs) register(program, spec, options.afterRun);
  return program;
}

function register(parent: Command, spec: CommandSpec, afterRun?: (spec: CommandSpec) => Promise<void> | void): void {
  const cmd = parent.command(spec.name);
  specOf.set(cmd, spec);
  cmd.summary(spec.summary);
  cmd.description(spec.description ?? spec.summary);
  for (const a of spec.args ?? []) {
    const arg = new Argument(a.name, a.description);
    if (a.default !== undefined) arg.default(a.default);
    // A required argument means a non-empty VALUE, not just a present token.
    if (a.name.startsWith("<")) {
      const nonEmpty = (value: string): string => {
        if (value.trim() === "") throw new InvalidArgumentError("must not be empty.");
        return value;
      };
      // A parser of a variadic argument replaces commander's own collecting, so it collects too.
      if (a.name.endsWith("...>"))
        arg.argParser((value: string, previous: string[] = []) => [...previous, nonEmpty(value)]);
      else arg.argParser(nonEmpty);
    }
    cmd.addArgument(arg);
  }
  for (const f of spec.flags ?? []) {
    const opt = new Option(f.flags, f.description);
    if (f.repeatable) {
      opt.argParser((value: string, previous: string[] = []) => [...previous, value]);
    }
    cmd.addOption(opt);
  }
  for (const sub of spec.subcommands ?? []) register(cmd, sub, afterRun);
  const run = spec.run;
  if (run) {
    cmd.action(async (...invocation: unknown[]) => {
      invocation.pop(); // the Command instance
      const flags = invocation.pop() as Record<string, unknown>;
      try {
        await run(invocation as (string | string[] | undefined)[], flags);
      } finally {
        await afterRun?.(spec);
      }
    });
  }
}

/** The Examples/notes sections a spec appends after commander's standard ones. */
function extraSections(cmd: Command, helper: Help): string {
  const spec = specOf.get(cmd);
  if (!spec || ((spec.examples?.length ?? 0) === 0 && !spec.notes)) return "";
  const width = helper.helpWidth ?? 80;
  const lines: string[] = [];
  if (spec.examples && spec.examples.length > 0) {
    lines.push(helper.styleTitle("Examples:"));
    // Inline, column-aligned notes (`$ cmd # note`) — a note on its own line reads as a stray fragment when
    // neighboring examples have none.
    const w = Math.max(...spec.examples.map((e) => e.cmd.length));
    for (const e of spec.examples) {
      lines.push(e.note ? `  $ ${e.cmd.padEnd(w)}   # ${e.note}` : `  $ ${e.cmd}`);
    }
    lines.push("");
  }
  if (spec.notes) {
    lines.push(...reflow(spec.notes, width, helper));
    lines.push("");
  }
  return `\n${lines.join("\n")}`;
}

/** Reflow notes to the help width: plain lines are prose (joined and wrapped via the helper's own `boxWrap`). */
function reflow(text: string, width: number, helper: Help): string[] {
  const out: string[] = [];
  let prose: string[] = [];
  const flush = (): void => {
    if (prose.length > 0) {
      out.push(...helper.boxWrap(prose.join(" "), width).split("\n"));
      prose = [];
    }
  };
  for (const line of text.split("\n")) {
    if (/^\s/.test(line)) {
      flush();
      out.push(line);
    } else if (line === "") {
      flush();
      out.push("");
    } else {
      prose.push(line);
    }
  }
  flush();
  return out;
}
