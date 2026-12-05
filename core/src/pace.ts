// Pace (spec module 16, #333): a pure function of an account's usage snapshot, its limits from the config repo
// (accounts/<login>.json), the ready-ticket count and the machine throttle. It gives the state the hub shows (the same
// tokens as hub/src/shared/pace.ts: AHEAD, ON_PACE, BEHIND, BURN, UNKNOWN with a why token), the most workers the
// account may run now, and the floor of one. Ported from hive-pace.sh (#274), hive-env.sh's stops and worker target,
// hive-at-mode.sh, hive-rate.sh and hive-reserve.sh; the shared vectors in core/test/pace-vectors.json pin it.
//
// The goal (#274): use the 5-hour window in exactly 5 hours (not 1–2 h and then dead, not under budget) without
// blowing the weekly cap. Dropped from the old governor: the local auto-tuner (pace-tuning.conf) and the pace log,
// because limits come only from the config repo, never from local files.
import type { AccountSettings, ProjectEntry } from "./shared/config.js";
import type { Result } from "./result.js";
import type { TrackerSnapshot } from "./tracker.js";
import type { UsageSnapshot } from "./usage.js";

export const FIVE_HOURS_MS = 5 * 3600_000;
export const WEEK_MS = 7 * 86_400_000;
/** a snapshot this old or older says nothing about now: pace is UNKNOWN and check A03 FAILs */
export const USAGE_STALE_MS = 30 * 60_000;
/** BEHIND when the 5-hour use is this far under the target (fixed; the AHEAD margin is the account's paceMargin) */
export const BEHIND_MARGIN = 10;
/** weekly BEHIND (#184): the week is under-used by this much at any point of it */
export const WEEKLY_BEHIND_MARGIN = 15;
/** the weekly guard: AHEAD when the week is used this much past its on-pace line */
export const WEEKLY_AHEAD_MARGIN = 5;
/** BURN (#31): inside this long before the weekly reset, with the week under-used by more than BURN_MARGIN */
export const BURN_MS = 24 * 3600_000;
export const BURN_MARGIN = 5;
/** BURN runs one worker more than the max, but never more than this */
export const BURN_CAP = 4;
/** a reserve peer at 100% of its 5-hour window is still able when the window resets within this */
export const RESERVE_RESET_SOON_MS = 3600_000;
export const READY_LABEL = "ready-for-agent";

export type PaceState = "AHEAD" | "ON_PACE" | "BEHIND" | "BURN" | "UNKNOWN";
/** UNKNOWN's reason, as one token the hub spells out (hub paceWhy): missing, unreadable, no-data, stale-<n>m, stale-<n>h */
export type UnknownWhy = string;

/** an account's usage as read from its cache file: the last good snapshot (and the latest refresh error), or why none */
export type UsageRead = { ok: true; snapshot: UsageSnapshot; error: string | null } | { ok: false; why: "missing" | "unreadable"; error: string };

/** the keys of accounts/<login>.json "limits", with their defaults and allowed ranges */
export const LIMITS = {
  /** 5-hour stop: at this % of the 5-hour window the account starts nothing until the window resets */
  fiveHourStop: { dflt: 90, min: 1, max: 100 },
  /** weekly stop: at this % of the week the account starts nothing, except in the resetSpendHours before the reset */
  weeklyStop: { dflt: 100, min: 1, max: 100 },
  /** the hours before the weekly reset in which the weekly stop does not apply (that window spends what is left) */
  resetSpendHours: { dflt: 24, min: 0, max: 72 },
  /** AHEAD when the 5-hour use is this many points over the target */
  paceMargin: { dflt: 10, min: 5, max: 20 },
  /** 1: a reserve account, which takes new tickets only while a regular account cannot work */
  reserve: { dflt: 0, min: 0, max: 1 },
} as const;
export type LimitKey = keyof typeof LIMITS;
export const DEFAULT_MAX_WORKERS = 3;
export const MAX_WORKERS_RANGE = { min: 1, max: 6 } as const;

/** every problem with an account's limits and maxWorkers; the config schema reports them, so a typo FAILs H03 */
export function limitProblems(limits: Record<string, number>, maxWorkers: number | null): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(limits)) {
    const spec = (LIMITS as Record<string, { min: number; max: number }>)[k];
    if (!spec) out.push(`limits.${k} is not a known limit (${Object.keys(LIMITS).join(", ")})`);
    else if (!Number.isInteger(v) || v < spec.min || v > spec.max) out.push(`limits.${k} must be a whole number from ${spec.min} to ${spec.max} (got ${v})`);
  }
  if (maxWorkers !== null && (!Number.isInteger(maxWorkers) || maxWorkers < MAX_WORKERS_RANGE.min || maxWorkers > MAX_WORKERS_RANGE.max))
    out.push(`maxWorkers must be a whole number from ${MAX_WORKERS_RANGE.min} to ${MAX_WORKERS_RANGE.max} or null (got ${maxWorkers})`);
  return out;
}

export interface PaceLimits {
  fiveHourStop: number;
  weeklyStop: number;
  resetSpendHours: number;
  paceMargin: number;
  reserve: boolean;
  maxWorkers: number;
  paused: boolean;
}

/** an account's validated settings with defaults filled in; a member without accounts/<login>.json gets all defaults */
export function paceLimits(a: AccountSettings | undefined): PaceLimits {
  const l = a?.limits ?? {};
  const v = (k: LimitKey) => l[k] ?? LIMITS[k].dflt;
  return {
    fiveHourStop: v("fiveHourStop"),
    weeklyStop: v("weeklyStop"),
    resetSpendHours: v("resetSpendHours"),
    paceMargin: v("paceMargin"),
    reserve: v("reserve") === 1,
    maxWorkers: a?.maxWorkers ?? DEFAULT_MAX_WORKERS,
    paused: a?.paused ?? false,
  };
}

export interface PaceInput {
  now: number;
  usage: UsageRead;
  limits: PaceLimits;
  /** ready tickets this account may take across the hive's projects; null when the tracker could not say */
  ready: number | null;
  /** the machine throttle: its reason, null when the machine is fine, an error when that is unknown */
  throttle: Result<string | null>;
  /** reserve accounts only: does a regular account need help (reserveNeeded)? null = nobody knows */
  needed?: boolean | null;
}

export type Stop = "paused" | "weekly" | "five-hour" | "throttled";

export interface Pace {
  state: PaceState;
  /** UNKNOWN only: why, as a token the hub spells out */
  why: UnknownWhy | null;
  /** the most workers that may run now: 0 at a stop, the floor of one while AHEAD or UNKNOWN, else the max (BURN: +1) */
  maxWorkers: number;
  /** 1: keep one worker running, in every state, while ready work exists and no stop applies */
  floor: 0 | 1;
  /** may it start new tickets (false at a stop, and for a reserve account nobody needs) */
  takeNew: boolean;
  stop: Stop | null;
  /** when the stop lifts (epoch ms); null when there is none or it is unknown */
  stopUntil: number | null;
  /** the 5-hour target % now (the share of the window gone); null without a window or fresh numbers */
  target: number | null;
  /** every number behind the state, for logs and `hive status` */
  explain: string;
}

/** the share of a window gone (3 decimals, like the old awk); null when its reset is unknown or past */
export function elapsed(resetsAt: number | null, windowMs: number, now: number): number | null {
  if (resetsAt === null || resetsAt <= now) return null;
  const e = Math.min(1, Math.max(0, (windowMs - (resetsAt - now)) / windowMs));
  return Math.round(e * 1000) / 1000;
}

/**
 * At the weekly stop, so start no work at all: used ≥ the account's weekly stop outside the resetSpendHours before the
 * reset (an unknown reset counts as outside), or at 100% with the reset ahead or unknown, grace or not. Unknown use: no.
 */
export function weeklyStopped(used: number | null, resetsAt: number | null, l: Pick<PaceLimits, "weeklyStop" | "resetSpendHours">, now: number): boolean {
  if (used === null) return false;
  if (used >= 100 && (resetsAt === null || resetsAt > now)) return true;
  return weeklyCapped(used, resetsAt, l, now);
}

function weeklyCapped(used: number, resetsAt: number | null, l: Pick<PaceLimits, "weeklyStop" | "resetSpendHours">, now: number): boolean {
  if (used < l.weeklyStop) return false;
  return resetsAt === null || resetsAt - now > l.resetSpendHours * 3600_000;
}

/** at the 5-hour stop with the window still open (an unknown reset counts as open) */
export function fiveHourStopped(used: number | null, resetsAt: number | null, stop: number, now: number): boolean {
  return used !== null && used >= stop && (resetsAt === null || resetsAt > now);
}

/** UNKNOWN's why token for a snapshot, or null when it is fresh and has data */
export function unknownWhy(u: UsageRead, now: number): UnknownWhy | null {
  if (!u.ok) return u.why;
  const s = u.snapshot;
  const age = now - s.at;
  if (age >= USAGE_STALE_MS) return age >= 3600_000 ? `stale-${Math.floor(age / 3600_000)}h` : `stale-${Math.floor(age / 60_000)}m`;
  // stamped in the future: a broken clock, not fresh data
  if (age < -5 * 60_000) return "unreadable";
  // no five_hour data at all (a login before its first API call): not a window
  if (s.fiveHour.usedPct === null && s.fiveHour.resetsAt === null) return "no-data";
  return null;
}

const STATE_WORD: Record<PaceState, string> = { AHEAD: "ahead", ON_PACE: "on pace", BEHIND: "behind", BURN: "burn", UNKNOWN: "unknown" };

export function pace(i: PaceInput): Pace {
  const { now, limits: l } = i;
  const why = unknownWhy(i.usage, now);
  // the hard stops use the last numbers there are, even stale ones; with no snapshot at all they are unknown
  const s = i.usage.ok ? i.usage.snapshot : null;
  const u5 = s?.fiveHour.usedPct ?? null;
  const r5 = s?.fiveHour.resetsAt ?? null;
  const u7 = s?.weekly.usedPct ?? null;
  const r7 = s?.weekly.resetsAt ?? null;
  const graceMs = l.resetSpendHours * 3600_000;

  let state: PaceState = "UNKNOWN";
  let target: number | null = null;
  let e7: number | null = null;
  if (why === null) {
    const e5 = elapsed(r5, FIVE_HOURS_MS, now);
    e7 = elapsed(r7, WEEK_MS, now);
    if (e5 === null) state = "BEHIND"; // no 5-hour window yet, or it is over: nothing used, so catch up
    else {
      target = Math.floor(e5 * 100 + 0.5);
      const t = e5 * 100;
      state = u5 === null ? "ON_PACE" : u5 > t + l.paceMargin ? "AHEAD" : u5 < t - BEHIND_MARGIN ? "BEHIND" : "ON_PACE";
    }
    if (u7 !== null && e7 !== null) {
      // BURN (#31): the reset is near and the week is under-used: spend it, never hold on the 5-hour pace
      if (r7! - now <= BURN_MS && 100 - u7 > (1 - e7) * 100 + BURN_MARGIN) state = "BURN";
      // weekly BEHIND (#184): under-used by more than 15 points at any point of the week
      if (state === "ON_PACE" && u7 < e7 * l.weeklyStop - WEEKLY_BEHIND_MARGIN) state = "BEHIND";
      // the weekly guard wins over the 5-hour pace, outside the reset-spend window
      if (r7! - now > graceMs && u7 > e7 * l.weeklyStop + WEEKLY_AHEAD_MARGIN) state = "AHEAD";
    }
    if (weeklyStopped(u7, r7, l, now)) state = "AHEAD";
  }

  const wStop = weeklyStopped(u7, r7, l, now);
  const fStop = fiveHourStopped(u5, r5, l.fiveHourStop, now);
  const throttled = i.throttle.ok && i.throttle.value !== null;
  const stop: Stop | null = l.paused ? "paused" : wStop ? "weekly" : fStop ? "five-hour" : throttled ? "throttled" : null;
  let stopUntil: number | null = null;
  if (stop === "weekly") stopUntil = r7 === null ? null : u7! >= 100 ? r7 : r7 - graceMs;
  else if (stop === "five-hour") stopUntil = r5;

  const capacity = stop === null ? 1 : 0;
  const effMax = state === "BURN" ? Math.max(l.maxWorkers, Math.min(BURN_CAP, l.maxWorkers + 1)) : l.maxWorkers;
  // never a burst on bad data: UNKNOWN usage or an unknown machine state keeps the floor of one, no more
  const holdToOne = state === "AHEAD" || state === "UNKNOWN" || !i.throttle.ok;
  const maxWorkers = capacity === 0 ? 0 : holdToOne ? Math.min(1, effMax) : effMax;
  const reserveIdle = l.reserve && i.needed !== true;
  // an unknown ready count keeps the floor (it is never read as zero work)
  const floor: 0 | 1 = capacity === 1 && !reserveIdle && (i.ready === null || i.ready > 0) ? 1 : 0;

  const n = (x: number | null, unit = "") => (x === null ? "?" : `${x}${unit}`);
  const explain = [
    state + (why ? `(${why})` : ""),
    `used5=${n(u5, "%")} target=${n(target, "%")} margin=${l.paceMargin}`,
    `used7=${n(u7, "%")} elapsed7=${n(e7)} weeklyStop=${l.weeklyStop}%`,
    `max=${maxWorkers}/${l.maxWorkers} floor=${floor} ready=${n(i.ready)}`,
    stop ? `stop=${stop}` : "",
    !i.throttle.ok ? `machine unknown: ${i.throttle.error}` : throttled ? `throttled: ${i.throttle.value}` : "",
    l.reserve ? `reserve: ${i.needed === true ? "needed" : i.needed === false ? "not needed" : "no word on the regular accounts"}` : "",
    i.usage.ok && i.usage.error ? `last usage refresh failed: ${i.usage.error}` : !i.usage.ok ? i.usage.error : "",
  ]
    .filter(Boolean)
    .join(" ");
  return { state, why, maxWorkers, floor, takeNew: capacity === 1 && !reserveIdle, stop, stopUntil, target, explain };
}

/** should a worker start now, with `running` running: BEHIND and BURN start up to the max; any other state only to the floor */
export function shouldStart(p: Pace, running: number): boolean {
  if (!p.takeNew) return false;
  if (p.state === "BEHIND" || p.state === "BURN") return p.floor === 1 && running < p.maxWorkers;
  return running < Math.min(p.floor, p.maxWorkers);
}

/**
 * Ready tickets for an account: open `ready-for-agent` issues assigned to it or to nobody, in the hive's unpaused
 * projects. null when any of those projects is missing from the tracker or could not be read: never 0 on no data.
 */
export function readyCount(t: TrackerSnapshot | null, projects: ProjectEntry[], login: string): number | null {
  if (!t) return null;
  let n = 0;
  for (const p of projects) {
    if (p.paused) continue;
    const snap = t.projects[p.repo];
    if (!snap || !snap.ok) return null;
    for (const i of snap.value.issues)
      if (i.labels.includes(READY_LABEL) && (i.assignees.length === 0 || i.assignees.some((a) => a.toLowerCase() === login.toLowerCase()))) n++;
  }
  return n;
}

export interface Peer {
  login: string;
  usage: UsageRead;
  limits: PaceLimits;
}

/** a regular account that can work: fresh usage, not at its weekly stop (unknown weekly counts as able), 5-hour not full */
function able(p: Peer, now: number): boolean {
  if (unknownWhy(p.usage, now) !== null || !p.usage.ok) return false;
  const s = p.usage.snapshot;
  if (weeklyStopped(s.weekly.usedPct, s.weekly.resetsAt, p.limits, now)) return false;
  const u5 = s.fiveHour.usedPct;
  if (u5 === null || u5 < 100) return true;
  return s.fiveHour.resetsAt !== null && s.fiveHour.resetsAt - now <= RESERVE_RESET_SOON_MS;
}

/**
 * The reserve policy (old hive-reserve.sh, hive.md rule 5): a reserve account takes new tickets only while some regular
 * account cannot work. null when no regular account has fresh usage: no evidence either way, so no decision (the
 * reserve then takes nothing new), rather than reading them all as unable.
 */
export function reserveNeeded(peers: Peer[], now: number): boolean | null {
  const regular = peers.filter((p) => !p.limits.reserve);
  if (!regular.some((p) => unknownWhy(p.usage, now) === null)) return null;
  return regular.some((p) => !able(p, now));
}

/**
 * May this account receive a reserve's hand-back (#226)? Never at or past its own weekly stop outside the reset-spend
 * window, and not with an unknown weekly use while it has a weekly stop under 100%.
 */
export function takesHandback(p: Peer, now: number): boolean {
  if (!able(p, now) || !p.usage.ok) return false;
  const w = p.usage.snapshot.weekly;
  if (w.usedPct === null) return p.limits.weeklyStop >= 100;
  return !weeklyCapped(w.usedPct, w.resetsAt, p.limits, now);
}

/** the AT state line (old hive-at-mode.sh): "MT" when the account is paused in the config repo, else "AT·<pace>" */
export function modeLabel(p: Pace): string {
  return p.stop === "paused" ? "MT" : `AT·${STATE_WORD[p.state]}`;
}

/**
 * The usage part of an account's line in the session prompt: weekly headroom in steps of 10 (so the prompt, whose change
 * ends a pass, moves rarely) and the stop. Stable wording: the triage skill reads it.
 */
export function promptUsage(p: Pace, u: UsageRead): string {
  if (p.stop === "paused") return "paused";
  const at = p.stop === "weekly" ? "at its weekly stop" : p.stop === "five-hour" ? "at its 5-hour stop" : p.stop === "throttled" ? "machine throttled" : "no stop";
  // a stale snapshot is plain "stale" here: its age moves every minute, and a prompt change ends the pass (#352 review)
  const why = p.why?.startsWith("stale-") ? "stale" : (p.why ?? "unreadable");
  if (p.state === "UNKNOWN" || !u.ok) return `usage unknown (${why}), ${at}`;
  const w = u.snapshot.weekly.usedPct;
  return `${w === null ? "weekly headroom unknown" : `weekly headroom ~${Math.floor((100 - Math.min(100, w)) / 10) * 10}%`}, ${at}`;
}

/** the rate lines for PR bodies (old hive-rate.sh): the 5-hour use so far and what it means for the week */
export function rateText(u: UsageRead, now: number): { rate: string; week: string } {
  const none = (why: string) => ({ rate: `usage snapshot unavailable (${why})`, week: "unavailable" });
  if (!u.ok) return none(u.why === "missing" ? "no snapshot yet" : `unreadable: ${u.error}`);
  const { usedPct: p, resetsAt: r } = u.snapshot.fiveHour;
  if (p === null || r === null) return none("no 5-hour window yet");
  const el = Math.round((5 - (r - now) / 3600_000) * 100) / 100;
  if (!(el > 0 && el <= 5)) return none(`the 5-hour window in the snapshot is not the current one`);
  const pr = Math.floor((p * 5) / el);
  const w = u.snapshot.weekly.usedPct;
  return {
    rate: `${p}% of the 5-hour window used in ${el.toFixed(2)} h, so a pace of ~${pr}% per 5 h (this covers all agents; exact token counts aren't exposed)`,
    week: `~${Math.floor((pr * 168) / 500)} full 5-hour windows/week at this pace (weekly window ${w === null ? "unknown" : `${w}%`} used)`,
  };
}
