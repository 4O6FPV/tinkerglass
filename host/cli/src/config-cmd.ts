// `tg config`: a mod's settings as the goggles hold them. The schema (types, ranges, live and secret
// marks) comes from the installed version's settings file, so it needs no checkout of the mod, and a
// value it does not allow is refused before anything is written.
import { device, devPath } from "../../core/src/contract.ts";
import { shq, type Device } from "../../core/src/device.ts";
import { getConfig, setConfig } from "../../core/src/install.ts";
import { checkSettingValue, type SettingRule } from "../../core/src/mod/manifest.ts";

export interface SchemaField extends SettingRule { live: boolean; secret: boolean }

/** The fields of `mod` in the installed settings file, as host/core/src/plan.ts settingsText writes it. */
export function parseSettingsSchema(text: string, mod: string): Record<string, SchemaField> {
  const fields: Record<string, SchemaField> = {};
  for (const line of text.split("\n")) {
    const [kind, owner, key, , , opts] = line.split("\t");
    if (owner !== mod || !key) continue;
    // a key such as `constructor` is a valid setting name, so only own properties count
    if (kind === "live" || kind === "secret") {
      if (Object.hasOwn(fields, key)) fields[key][kind] = true;
      continue;
    }
    if (!["bool", "int", "enum", "string"].includes(kind) || Object.hasOwn(fields, key)) continue;
    const field: SchemaField = { type: kind, live: false, secret: false };
    if (kind === "enum") field.options = opts ? opts.split("|") : [];
    if (kind === "int" && opts) [field.min, field.max, field.step] = opts.split("|").slice(0, 3).map(Number);
    fields[key] = field;
  }
  return fields;
}

/** The installed version's schema of a mod; null when the goggles' settings file cannot be read. */
export async function installedSchema(dev: Device, mod: string): Promise<Record<string, SchemaField> | null> {
  const r = await dev.sh(`cat ${shq(devPath("current", device.files.settings))}`);
  return r.code === 0 ? parseSettingsSchema(r.out, mod) : null;
}

/** `value` is left out for an unknown key: the schema cannot say it is not a password. */
export interface ConfigProblem { key: string; value?: string; reason: string; allowed?: unknown }

const problemText = (p: ConfigProblem) => {
  if (p.value === undefined) return `  ${p.key}: ${p.reason}`;
  return `  ${p.key}: ${JSON.stringify(p.value)} ${p.reason}`;
};

/** A change refused before anything was written. */
export class ConfigRefused extends Error {
  readonly mod: string;
  readonly problems: ConfigProblem[];
  constructor(mod: string, problems: ConfigProblem[]) {
    super(`settings of ${mod} not changed:\n${problems.map(problemText).join("\n")}`);
    this.mod = mod;
    this.problems = problems;
  }
}

/** Each value checked against the schema: the values in the form the goggles store, or every problem.
 *  Without a schema (the settings file unreadable) nothing is checked here; tgd still refuses unknown keys. */
export function checkChanges(
  mod: string, schema: Record<string, SchemaField> | null, values: Record<string, string>,
): { values: Record<string, string>; problems: ConfigProblem[] } {
  if (!schema) return { values, problems: [] };
  const known = Object.keys(schema);
  const checked: Record<string, string> = {};
  const problems: ConfigProblem[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(schema, key)) {
      const reason = known.length ? `is not a setting of ${mod} (settings: ${known.join(", ")})` : `is not a setting: ${mod} has none`;
      problems.push({ key, reason, allowed: { keys: known } });
      continue;
    }
    const r = checkSettingValue(schema[key], value);
    if (r.ok) checked[key] = r.value;
    else problems.push({ key, value, reason: r.reason, allowed: r.allowed });
  }
  return { values: checked, problems };
}

export interface ConfigOutcome {
  config: Record<string, string>;
  reload: boolean;
  schema: Record<string, SchemaField> | null;
}

/** Show a mod's settings, or change some through tgd's writer after checking them; throws ConfigRefused. */
export async function changeConfig(dev: Device, mod: string, values: Record<string, string>): Promise<ConfigOutcome> {
  const schema = await installedSchema(dev, mod);
  if (!Object.keys(values).length) return { config: await getConfig(dev, mod), reload: false, schema };
  const checked = checkChanges(mod, schema, values);
  if (checked.problems.length) throw new ConfigRefused(mod, checked.problems);
  return { ...(await setConfig(dev, mod, checked.values)), schema };
}
