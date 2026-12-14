// Command registry of `tg` (separate module so command files can register
// themselves without an import cycle).
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export interface Args {
  cmd: string;
  pos: string[];
  flags: Map<string, string | true>;
  modRemovals?: (string | true)[];
  json: boolean;
}

export type Out = (human: string, data?: unknown) => void;

export interface Command {
  summary: string;
  usage: string;
  run: (a: Args, out: Out) => Promise<number> | number;
  /** not listed by `tg help` (an old name kept working) */
  hidden?: boolean;
}

export const commands: Record<string, Command> = {};

export function register(name: string, c: Command) {
  commands[name] = c;
}

/** Commands for developing tinkerglass itself are `tg dev <name>`, registered as "dev <name>". */
export const DEV = "dev ";
export const MOD = "mod ";

/** Keep an old top-level name working, unlisted, for a command that moved under `tg dev`. */
export function alias(old: string, name: string) {
  const c = commands[name];
  commands[old] = {
    ...c, hidden: true,
    run: (a, out) => {
      if (!a.json) process.stderr.write(`(tg ${old} is now tg ${name})\n`);
      return c.run(a, out);
    },
  };
}
