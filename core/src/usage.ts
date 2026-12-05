// The usage snapshot per account (spec module 16, #333). The daemon is its only producer: every tick it calls
// refreshUsage for each account in machine.json, which reads Anthropic's OAuth usage endpoint with that account's own
// Claude Code login at most every USAGE_REFRESH_MS and writes cache/usage.<login>.json. Everything else (pace, check
// A03, the hub report, the session prompt) reads that file. Lessons carried over from hive-usage.sh:
//  - the access token is read from the macOS keychain or <claudeConfigDir>/.credentials.json and is never printed,
//    logged or put on a command line: it goes only into the request's Authorization header;
//  - an expired login is never refreshed (refresh tokens rotate, so refreshing here would log Claude Code out); the
//    snapshot keeps its last good numbers, the error is recorded and A03 FAILs once they are 30 min old;
//  - resets_at comes as an ISO string with fractional seconds and an offset (hive-rate.sh), and a reset at the epoch
//    (1970) means no window has started yet.
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { CheckResult } from "./checks/types.js";
import type { HiveConfig, MachineAccount } from "./shared/config.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { pace, paceLimits, readyCount, USAGE_STALE_MS, type Pace, type UsageRead } from "./pace.js";
import { err, ok, type Result } from "./result.js";
import type { UsageSnapshot as ReportUsage } from "./shared/protocol.js";
import { readThrottle } from "./throttle.js";
import { readTracker, type TrackerSnapshot } from "./tracker.js";

export const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
/** how often the daemon asks the endpoint; well inside USAGE_STALE_MS so one failed call does not make pace UNKNOWN */
export const USAGE_REFRESH_MS = 5 * 60_000;
/** a reset at or before this is the epoch placeholder: no window has started */
const NO_WINDOW_MS = 86_400_000;
/** a snapshot stamped further ahead than this is from a broken clock, not fresh */
export const USAGE_FUTURE_MS = 5 * 60_000;
/** a tracker snapshot older than this gives no ready count (null, never its old number) */
export const READY_FRESH_MS = 10 * 60_000;

export interface UsageWindow {
  /** percent of the window used, whole numbers (floored); null when the endpoint gave none */
  usedPct: number | null;
  /** epoch ms the window resets; null when no window has started */
  resetsAt: number | null;
}

export interface UsageSnapshot {
  /** epoch ms the numbers were read */
  at: number;
  fiveHour: UsageWindow;
  weekly: UsageWindow;
}

/** what cache/usage.<login>.json holds */
export interface UsageFile {
  version: 1;
  login: string;
  /** the last good snapshot; null until the first good read */
  snapshot: UsageSnapshot | null;
  attemptedAt: number;
  /** why the most recent attempt failed; null when it worked */
  error: string | null;
}

export const usageFile = (p: Paths, login: string) => join(p.cache, `usage.${login}.json`);

const expandHome = (io: Io, d: string) => (d === "~" || d.startsWith("~/") ? join(io.home, d.slice(1)) : d);

/**
 * The macOS keychain items Claude Code may keep this config dir's login under: with CLAUDE_CONFIG_DIR set it adds the
 * first 8 hex digits of the dir's sha256; the default ~/.claude login is also stored without a suffix.
 */
export function keychainServices(io: Io, claudeConfigDir: string): string[] {
  const dir = expandHome(io, claudeConfigDir);
  const hashed = `Claude Code-credentials-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}`;
  return dir === join(io.home, ".claude") ? [hashed, "Claude Code-credentials"] : [hashed];
}

/** the raw credentials JSON of an account's Claude Code login, or why there is none */
async function readCredentials(io: Io, a: MachineAccount): Promise<Result<string>> {
  const looked: string[] = [];
  if (io.platform === "darwin")
    for (const s of keychainServices(io, a.claudeConfigDir)) {
      const r = await io.run("security", ["find-generic-password", "-s", s, "-w"]);
      if (!r.ok) return err(`cannot read the keychain: ${r.error}`);
      if (r.value.code === 0 && r.value.stdout.trim()) return ok(r.value.stdout);
      // 44: no such item; anything else is the keychain refusing, which must not read as "not signed in"
      if (r.value.code !== 44) return err(`keychain item "${s}": security exited ${r.value.code}: ${r.value.stderr.trim().split("\n").pop() ?? ""}`);
      looked.push(`keychain "${s}"`);
    }
  const file = join(expandHome(io, a.claudeConfigDir), ".credentials.json");
  if (io.exists(file)) return io.readFile(file);
  looked.push(file);
  return err(`no Claude Code login for ${a.login} (looked in ${looked.join(", ")}): sign in with CLAUDE_CONFIG_DIR=${a.claudeConfigDir} claude`);
}

/** the access token from credentials JSON; an expired one is an error, never refreshed here */
export function accessToken(raw: string, now: number): Result<string> {
  let c: unknown;
  try {
    c = JSON.parse(raw);
  } catch {
    return err("the Claude Code credentials are not valid JSON");
  }
  const o = (c as { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } } | null)?.claudeAiOauth;
  if (typeof o?.accessToken !== "string" || o.accessToken === "") return err("the Claude Code credentials have no OAuth access token");
  if (typeof o.expiresAt === "number" && o.expiresAt > 0 && o.expiresAt <= now)
    return err(`the Claude Code login expired at ${new Date(o.expiresAt).toISOString()}; a running Claude session refreshes it (the hive never does: refresh tokens rotate and would log Claude Code out)`);
  return ok(o.accessToken);
}

/** one window of the endpoint's answer: utilization floored, resets_at (ISO with offset and fractions) to epoch ms */
function parseWindow(w: unknown, name: string): Result<UsageWindow> {
  if (w === undefined || w === null) return ok({ usedPct: null, resetsAt: null });
  if (typeof w !== "object") return err(`${name} is not an object`);
  const { utilization: u, resets_at: r } = w as { utilization?: unknown; resets_at?: unknown };
  if (u !== undefined && u !== null && (typeof u !== "number" || !Number.isFinite(u) || u < 0)) return err(`${name}.utilization is ${JSON.stringify(u)}`);
  let resetsAt: number | null = null;
  if (typeof r === "number" && Number.isFinite(r)) resetsAt = r < 1e12 ? r * 1000 : r;
  else if (typeof r === "string") {
    const t = Date.parse(r);
    if (Number.isNaN(t)) return err(`${name}.resets_at is not a time: ${JSON.stringify(r)}`);
    resetsAt = t;
  } else if (r !== undefined && r !== null) return err(`${name}.resets_at is ${JSON.stringify(r)}`);
  if (resetsAt !== null && resetsAt <= NO_WINDOW_MS) resetsAt = null;
  return ok({ usedPct: typeof u === "number" ? Math.floor(u) : null, resetsAt });
}

/** the usage endpoint's body as a snapshot taken at `at` */
export function parseUsageBody(body: string, at: number): Result<UsageSnapshot> {
  let j: unknown;
  try {
    j = JSON.parse(body);
  } catch {
    return err("the usage endpoint's answer is not JSON");
  }
  if (typeof j !== "object" || j === null || !("five_hour" in j || "seven_day" in j)) return err("the usage endpoint's answer has neither five_hour nor seven_day");
  const o = j as { five_hour?: unknown; seven_day?: unknown };
  const fiveHour = parseWindow(o.five_hour, "five_hour");
  if (!fiveHour.ok) return err(`unexpected usage answer: ${fiveHour.error}`);
  const weekly = parseWindow(o.seven_day, "seven_day");
  if (!weekly.ok) return err(`unexpected usage answer: ${weekly.error}`);
  return ok({ at, fiveHour: fiveHour.value, weekly: weekly.value });
}

const isWindow = (w: unknown): w is UsageWindow =>
  typeof w === "object" && w !== null && ["usedPct", "resetsAt"].every((k) => (w as Record<string, unknown>)[k] === null || typeof (w as Record<string, unknown>)[k] === "number");

/** the account's usage as pace and A03 see it: the last good snapshot (with the latest error), or why there is none */
export function readUsage(io: Io, p: Paths, login: string): UsageRead {
  const f = usageFile(p, login);
  if (!io.exists(f)) return { ok: false, why: "missing", error: `no usage snapshot yet (${f})` };
  const r = readJson<UsageFile>(io, f);
  if (!r.ok) return { ok: false, why: "unreadable", error: r.error };
  const v = r.value;
  if (typeof v !== "object" || v === null || v.version !== 1 || (v.error !== null && typeof v.error !== "string"))
    return { ok: false, why: "unreadable", error: `${f}: not a usage snapshot file` };
  if (v.snapshot === null) return { ok: false, why: "missing", error: `no good usage read yet${v.error ? `: ${v.error}` : ""}` };
  const s = v.snapshot;
  if (typeof s !== "object" || typeof s.at !== "number" || !isWindow(s.fiveHour) || !isWindow(s.weekly))
    return { ok: false, why: "unreadable", error: `${f}: the snapshot is malformed` };
  return { ok: true, snapshot: s, error: v.error };
}

function readFile(io: Io, p: Paths, login: string): UsageFile | null {
  const r = readJson<UsageFile>(io, usageFile(p, login));
  return r.ok && typeof r.value === "object" && r.value !== null && r.value.version === 1 ? r.value : null;
}

/** what refreshUsage left in the file, and whether this call read the endpoint (not stored) */
export type RefreshedUsage = UsageFile & { attempted: boolean };

/**
 * Refresh one account's snapshot when the last attempt is USAGE_REFRESH_MS old (the daemon is the only caller). A
 * failure keeps the last good snapshot and records why; the result is what the file now holds, or an error when it
 * could not be written.
 */
export async function refreshUsage(io: Io, p: Paths, a: MachineAccount, everyMs = USAGE_REFRESH_MS): Promise<Result<RefreshedUsage>> {
  const prev = readFile(io, p, a.login);
  const now = io.now();
  if (prev && now - prev.attemptedAt < everyMs && now >= prev.attemptedAt) return ok({ ...prev, attempted: false });
  const write = (snapshot: UsageSnapshot | null, error: string | null): Result<RefreshedUsage> => {
    const file: UsageFile = { version: 1, login: a.login, snapshot, attemptedAt: now, error };
    const w = io.mkdirp(p.cache);
    if (!w.ok) return err(`usage ${a.login}: ${w.error}`);
    const r = writeJson(io, usageFile(p, a.login), file);
    return r.ok ? ok({ ...file, attempted: true }) : err(`usage ${a.login}: cannot write the snapshot: ${r.error}`);
  };
  const keep = prev?.snapshot ?? null;
  const creds = await readCredentials(io, a);
  if (!creds.ok) return write(keep, creds.error);
  const token = accessToken(creds.value, now);
  if (!token.ok) return write(keep, token.error);
  const res = await io.http(USAGE_URL, {
    method: "GET",
    headers: { Authorization: `Bearer ${token.value}`, "anthropic-beta": "oauth-2025-04-20" },
    timeoutMs: 20_000,
  });
  if (!res.ok) return write(keep, `usage endpoint unreachable: ${res.error}`);
  if (res.value.status !== 200) return write(keep, `usage endpoint answered HTTP ${res.value.status}`);
  const snap = parseUsageBody(res.value.body, now);
  return snap.ok ? write(snap.value, null) : write(keep, snap.error);
}

const mins = (ms: number) => `${Math.floor(ms / 60_000)} min`;

/** check A03 (spec section 8): the account's usage snapshot is under 30 min old; missing or unreadable is UNKNOWN */
export function usageCheck(login: string, u: UsageRead | undefined, now: number): CheckResult {
  const scope = `account:${login}`;
  const r = (status: CheckResult["status"], detail: string): CheckResult => ({ id: "A03", scope, status, detail });
  if (!u) return r("UNKNOWN", "usage snapshot not read");
  if (!u.ok) return r("UNKNOWN", u.error);
  const s = u.snapshot;
  const age = now - s.at;
  const last = u.error ? `; last refresh failed: ${u.error}` : "";
  if (age < -USAGE_FUTURE_MS) return r("UNKNOWN", `usage snapshot is stamped ${mins(-age)} in the future: this machine's clock is wrong`);
  if (age >= USAGE_STALE_MS) return r("FAIL", `usage snapshot is ${mins(age)} old${last}`);
  if (s.fiveHour.usedPct === null && s.fiveHour.resetsAt === null && s.weekly.usedPct === null && s.weekly.resetsAt === null)
    return r("UNKNOWN", "usage snapshot has no rate-limit data");
  return r("PASS", `5h ${s.fiveHour.usedPct ?? "?"}%, weekly ${s.weekly.usedPct ?? "?"}%, ${mins(Math.max(0, age))} old${last}`);
}

/** the `usage` of the account's hub report (spec section 5); null when there is no good snapshot */
export function usageReport(u: UsageRead): ReportUsage | null {
  return u.ok ? { at: u.snapshot.at, fiveHour: u.snapshot.fiveHour.usedPct, weekly: u.snapshot.weekly.usedPct } : null;
}

/** this account's pace now, from its snapshot, its limits in the config repo, the hive's tracker and the machine throttle */
export function paceFor(io: Io, p: Paths, hive: HiveConfig, login: string, tracker: TrackerSnapshot | null): Pace {
  return pace({
    now: io.now(),
    usage: readUsage(io, p, login),
    limits: paceLimits(hive.accounts[login]),
    ready: readyCount(tracker, hive.projects, login),
    throttle: readThrottle(io, p),
    // reserve accounts need their peers' usage, which reaches a machine only through the hub (not delivered yet)
    needed: null,
  });
}

/**
 * Pace and usage for the session prompt (#330's placeholders): the session's own account always (no snapshot reads as
 * UNKNOWN, never as the configured max), and every other account of the hive this machine has a snapshot for.
 */
export function promptUsages(io: Io, p: Paths, hive: HiveConfig, self: string): Record<string, { pace: Pace; usage: UsageRead }> {
  // the daemon refreshes the tracker every few minutes; an older one says nothing about ready work now
  const t = readTracker(io, p, hive.id);
  const tracker = t && io.now() - t.fetchedAt < READY_FRESH_MS ? t : null;
  const out: Record<string, { pace: Pace; usage: UsageRead }> = {};
  for (const login of new Set([self, ...Object.keys(hive.accounts)])) {
    const usage = readUsage(io, p, login);
    if (login !== self && !usage.ok && usage.why === "missing") continue;
    out[login] = { pace: paceFor(io, p, hive, login, tracker), usage };
  }
  return out;
}
