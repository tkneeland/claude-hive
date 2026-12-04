// Load machine.json and each hive's config repo (spec module 2). The config clone is read-only for the core: it is
// reset to the remote head on every sync, and all writes go through the hub (spec section 4).
import { join } from "node:path";
import { defaultBranch, gh, git, gitLine } from "../io/git.js";
import { readJson, writeJson, type Io } from "../io/types.js";
import { limitProblems } from "../pace.js";
import type { Paths } from "../paths.js";
import { err, ok, type Result } from "../result.js";
import { parseAccount, parseHiveSettings, parseMachine, parseProjects, type AccountSettings, type HiveConfig, type MachineConfig } from "../shared/config.js";

export function loadMachine(io: Io, p: Paths): Result<MachineConfig> {
  if (!io.exists(p.machineFile)) return err(`${p.machineFile} does not exist: run \`hive install\``);
  const raw = readJson(io, p.machineFile);
  return raw.ok ? parseMachine(raw.value) : raw;
}

export interface ConfigSync {
  /** epoch ms of the last successful fetch, or null if there never was one */
  fetchedAt: number | null;
  head: string | null;
  /** the error from the most recent attempt, if it failed */
  error: string | null;
  attemptedAt: number;
}

export function readConfigSync(io: Io, p: Paths, hive: string): ConfigSync | null {
  const r = readJson<ConfigSync>(io, p.configSync(hive));
  return r.ok ? r.value : null;
}

/** clone or fast-forward the hive's config clone; records the outcome so check H01 can judge its age */
export async function syncConfig(io: Io, p: Paths, hive: string): Promise<ConfigSync> {
  const dir = p.config(hive);
  const prev = readConfigSync(io, p, hive);
  const attemptedAt = io.now();
  const fail = (error: string): ConfigSync => {
    const s: ConfigSync = { fetchedAt: prev?.fetchedAt ?? null, head: prev?.head ?? null, error, attemptedAt };
    writeJson(io, p.configSync(hive), s);
    return s;
  };
  if (!io.exists(join(dir, ".git"))) {
    const made = io.mkdirp(p.hive(hive));
    if (!made.ok) return fail(made.error);
    const c = await gh(io, "repo", "clone", hive, dir, "--", "--quiet");
    if (!c.ok) return fail(`clone ${hive}: ${c.error}`);
  } else {
    const f = await git(io, dir, "fetch", "--quiet", "--prune", "origin");
    if (!f.ok) return fail(`fetch ${hive}: ${f.error}`);
  }
  const b = await defaultBranch(io, dir);
  if (!b.ok) return fail(b.error);
  const reset = await git(io, dir, "reset", "--quiet", "--hard", `origin/${b.value}`);
  if (!reset.ok) return fail(reset.error);
  const head = await gitLine(io, dir, "rev-parse", "HEAD");
  if (!head.ok) return fail(head.error);
  const s: ConfigSync = { fetchedAt: attemptedAt, head: head.value, error: null, attemptedAt };
  writeJson(io, p.configSync(hive), s);
  return s;
}

/** parse every file in the config clone; any problem fails the whole hive (check H03) */
export function loadHive(io: Io, p: Paths, hive: string): Result<HiveConfig> {
  const dir = p.config(hive);
  const problems: string[] = [];
  const settingsRaw = readJson(io, join(dir, "hive.json"));
  const settings = settingsRaw.ok ? parseHiveSettings(settingsRaw.value) : settingsRaw;
  if (!settings.ok) problems.push(settings.error);
  const projectsRaw = readJson(io, join(dir, "projects.json"));
  const projects = projectsRaw.ok ? parseProjects(projectsRaw.value) : projectsRaw;
  if (!projects.ok) problems.push(projects.error);
  const accounts: Record<string, AccountSettings> = {};
  const accDir = join(dir, "accounts");
  if (io.exists(accDir)) {
    const names = io.list(accDir);
    if (!names.ok) problems.push(names.error);
    else
      for (const f of names.value) {
        if (!f.endsWith(".json")) continue;
        const login = f.slice(0, -5);
        const raw = readJson(io, join(accDir, f));
        const a = raw.ok ? parseAccount(login, raw.value) : raw;
        // the limit keys and ranges belong to pace (#333): an unknown key or a value out of range FAILs H03, never a default
        const bad = a.ok ? limitProblems(a.value.limits, a.value.maxWorkers).map((x) => `accounts/${login}.json: ${x}`) : [];
        if (a.ok && !bad.length) accounts[login] = a.value;
        else problems.push(...(a.ok ? bad : [a.error]));
      }
  }
  if (problems.length || !settings.ok || !projects.ok) return err(problems.join("; "));
  return ok({ id: hive, settings: settings.value, projects: projects.value, accounts });
}
