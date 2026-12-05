// The machine throttle (spec module 16, from hive-throttle.sh, #179): the daemon samples this machine's load, heat and
// memory every tick, and while any is over its threshold pace stops starting workers (stop "throttled": max 0, floor 0).
// Running workers finish. Lessons carried over:
//  - on at the first bad sample, off only after THROTTLE_CLEAR_MS of healthy samples in a row (no flapping);
//  - the episode's start is kept apart from its reason, so a reason change does not restart the clock;
//  - a signal that cannot be read is an error, never "healthy": pace then holds to one worker (no burst on bad data).
//    Only heat may be absent, because many machines have no sensor the OS exposes; that is reported, not guessed.
// The old crash-loop backoff now lives in supervise.ts (check M06).
import { join } from "node:path";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { err, ok, type Result } from "./result.js";

export const THROTTLE = {
  /** 5-minute load average per core */
  loadPerCore: 2.0,
  /** Windows has no load average: CPU busy % instead */
  cpuBusyPct: 95,
  /** macOS CPU_Speed_Limit under this % is thermal throttling */
  cpuSpeedMin: 80,
  /** Linux: the hottest thermal zone at or over this */
  tempC: 90,
  /** free memory under this % */
  memFreePct: 10,
  /** healthy this long in a row before the throttle lifts */
  clearMs: 15 * 60_000,
  /** a throttle state older than this is not current (the daemon stopped ticking) */
  staleMs: 5 * 60_000,
} as const;

export interface MachineSample {
  /** 5-minute load average; null on Windows */
  load5: number | null;
  ncpu: number;
  /** Windows: CPU busy %; null elsewhere */
  cpuBusy: number | null;
  /** macOS thermal speed limit %; null without one */
  cpuSpeed: number | null;
  /** Linux hottest zone °C; null without one */
  tempC: number | null;
  memFreePct: number;
}

/** every signal over its threshold, as "signal=reading"; empty when the machine is fine */
export function badSignals(s: MachineSample): string[] {
  const bad: string[] = [];
  if (s.load5 !== null && s.load5 >= THROTTLE.loadPerCore * s.ncpu) bad.push(`load=${s.load5}/${s.ncpu}cpu`);
  if (s.cpuBusy !== null && s.cpuBusy >= THROTTLE.cpuBusyPct) bad.push(`cpu=${s.cpuBusy}%`);
  if (s.cpuSpeed !== null && s.cpuSpeed < THROTTLE.cpuSpeedMin) bad.push(`heat=cpu-limit-${s.cpuSpeed}%`);
  if (s.tempC !== null && s.tempC >= THROTTLE.tempC) bad.push(`heat=${s.tempC}C`);
  if (s.memFreePct < THROTTLE.memFreePct) bad.push(`mem=${s.memFreePct}%free`);
  return bad;
}

export interface ThrottleState {
  /** why the machine is throttled; null when it is not */
  reason: string | null;
  /** when this throttle episode began */
  since: number | null;
  /** while throttled: when the current run of healthy samples began */
  healthySince: number | null;
  sampledAt: number;
  /** the last sample could not be taken: the state above is the last known one */
  error: string | null;
}

/** one sample's effect (pure): on at the first bad sample, off after THROTTLE.clearMs healthy in a row */
export function throttleStep(prev: ThrottleState | null, sample: Result<string[]>, now: number): ThrottleState {
  const base: ThrottleState = prev ?? { reason: null, since: null, healthySince: null, sampledAt: now, error: null };
  if (!sample.ok) return { ...base, sampledAt: now, error: sample.error };
  const bad = sample.value;
  if (bad.length) return { reason: bad.join(" "), since: base.reason !== null ? base.since : now, healthySince: null, sampledAt: now, error: null };
  if (base.reason === null) return { reason: null, since: null, healthySince: null, sampledAt: now, error: null };
  const healthySince = base.healthySince ?? now;
  if (now - healthySince >= THROTTLE.clearMs) return { reason: null, since: null, healthySince: null, sampledAt: now, error: null };
  return { ...base, healthySince, sampledAt: now, error: null };
}

const num = (s: string | undefined): number | null => {
  const n = Number(s);
  return s !== undefined && s.trim() !== "" && Number.isFinite(n) ? n : null;
};

async function sampleDarwin(io: Io): Promise<Result<MachineSample>> {
  const r = await io.run("sysctl", ["-n", "vm.loadavg", "hw.ncpu", "kern.memorystatus_level"]);
  if (!r.ok) return r;
  if (r.value.code !== 0) return err(`sysctl exited ${r.value.code}: ${r.value.stderr.trim()}`);
  const [loadLine, cpuLine, memLine] = r.value.stdout.split("\n");
  const load5 = num(loadLine?.replace(/[{}]/g, " ").trim().split(/\s+/)[1]);
  const ncpu = num(cpuLine);
  const mem = num(memLine);
  if (load5 === null || ncpu === null || ncpu < 1 || mem === null) return err(`sysctl gave no load, cpu count or free memory: ${JSON.stringify(r.value.stdout.trim())}`);
  const t = await io.run("pmset", ["-g", "therm"]);
  if (!t.ok) return t;
  if (t.value.code !== 0) return err(`pmset -g therm exited ${t.value.code}: ${t.value.stderr.trim()}`);
  // Apple silicon reports no CPU_Speed_Limit: no thermal limit is being applied
  const speed = /CPU_Speed_Limit\s*=\s*(\d+)/.exec(t.value.stdout);
  return ok({ load5, ncpu, cpuBusy: null, cpuSpeed: speed ? Number(speed[1]) : null, tempC: null, memFreePct: mem });
}

function sampleLinux(io: Io): Result<MachineSample> {
  const la = io.readFile("/proc/loadavg");
  if (!la.ok) return la;
  const load5 = num(la.value.trim().split(/\s+/)[1]);
  const ci = io.readFile("/proc/cpuinfo");
  if (!ci.ok) return ci;
  const ncpu = ci.value.split("\n").filter((l) => /^processor\s*:/.test(l)).length;
  const mi = io.readFile("/proc/meminfo");
  if (!mi.ok) return mi;
  const kb = (k: string) => num(new RegExp(`^${k}:\\s*(\\d+)`, "m").exec(mi.value)?.[1]);
  const total = kb("MemTotal");
  const avail = kb("MemAvailable");
  if (load5 === null || ncpu < 1 || total === null || total <= 0 || avail === null)
    return err("/proc gave no load average, cpu count or MemTotal/MemAvailable");
  let tempC: number | null = null;
  const zones = "/sys/class/thermal";
  if (io.exists(zones)) {
    const names = io.list(zones);
    if (!names.ok) return names;
    for (const z of names.value.filter((n) => n.startsWith("thermal_zone"))) {
      const t = io.readFile(join(zones, z, "temp"));
      // a zone whose sensor cannot be read right now (some ACPI zones) is skipped; the others still count
      const v = t.ok ? num(t.value.trim()) : null;
      if (v !== null && (tempC === null || v / 1000 > tempC)) tempC = Math.floor(v / 1000);
    }
  }
  return ok({ load5, ncpu, cpuBusy: null, cpuSpeed: null, tempC, memFreePct: Math.floor((avail * 100) / total) });
}

const WIN_PS =
  "$o=Get-CimInstance Win32_OperatingSystem; $c=@(Get-CimInstance Win32_Processor); " +
  "[pscustomobject]@{free=$o.FreePhysicalMemory; total=$o.TotalVisibleMemorySize; busy=($c | Measure-Object LoadPercentage -Average).Average; " +
  "ncpu=($c | Measure-Object NumberOfLogicalProcessors -Sum).Sum} | ConvertTo-Json -Compress";

async function sampleWindows(io: Io): Promise<Result<MachineSample>> {
  const r = await io.run("powershell", ["-NoProfile", "-NonInteractive", "-Command", WIN_PS]);
  if (!r.ok) return r;
  if (r.value.code !== 0) return err(`powershell exited ${r.value.code}: ${r.value.stderr.trim()}`);
  let j: { free?: unknown; total?: unknown; busy?: unknown; ncpu?: unknown };
  try {
    j = JSON.parse(r.value.stdout);
  } catch {
    return err(`powershell gave no JSON: ${JSON.stringify(r.value.stdout.trim().slice(0, 80))}`);
  }
  const [free, total, busy, ncpu] = [j.free, j.total, j.busy, j.ncpu].map((v) => (typeof v === "number" && Number.isFinite(v) ? v : null));
  if (free == null || total == null || total <= 0 || busy == null || ncpu == null || ncpu < 1) return err(`powershell gave incomplete numbers: ${r.value.stdout.trim()}`);
  return ok({ load5: null, ncpu, cpuBusy: Math.round(busy), cpuSpeed: null, tempC: null, memFreePct: Math.floor((free * 100) / total) });
}

export function sampleMachine(io: Io): Promise<Result<MachineSample>> {
  if (io.platform === "darwin") return sampleDarwin(io);
  if (io.platform === "linux") return Promise.resolve(sampleLinux(io));
  return sampleWindows(io);
}

export const throttleFile = (p: Paths) => join(p.cache, "throttle.json");

/** sample and record (the daemon, every tick) */
export async function tickThrottle(io: Io, p: Paths): Promise<Result<ThrottleState>> {
  const prev = readJson<ThrottleState>(io, throttleFile(p));
  const s = await sampleMachine(io);
  // a file that parses but is not a throttle state starts over rather than carrying junk forward (#352 review)
  const last = prev.ok && wellFormed(prev.value) ? prev.value : null;
  const next = throttleStep(last, s.ok ? ok(badSignals(s.value)) : s, io.now());
  const w = writeJson(io, throttleFile(p), next);
  return w.ok ? ok(next) : err(`cannot write the throttle state: ${w.error}`);
}

const numOrNull = (v: unknown) => v === null || typeof v === "number";
const strOrNull = (v: unknown) => v === null || typeof v === "string";
function wellFormed(s: unknown): s is ThrottleState {
  if (typeof s !== "object" || s === null) return false;
  const t = s as Record<string, unknown>;
  return typeof t.sampledAt === "number" && strOrNull(t.reason) && numOrNull(t.since) && numOrNull(t.healthySince) && strOrNull(t.error);
}

/** the throttle as pace takes it: the reason, null when fine, an error when it is not known now */
export function readThrottle(io: Io, p: Paths): Result<string | null> {
  const r = readJson<ThrottleState>(io, throttleFile(p));
  if (!r.ok) return err(`machine throttle never sampled (${r.error})`);
  const s = r.value;
  if (!wellFormed(s)) return err("the throttle state is malformed");
  if (io.now() - s.sampledAt >= THROTTLE.staleMs) return err(`machine throttle last sampled ${Math.floor((io.now() - s.sampledAt) / 60_000)} min ago`);
  // a throttle that was on stays on while sampling fails; a machine that was fine is unknown now
  if (s.error) return s.reason !== null ? ok(`${s.reason} (last known; sampling now fails: ${s.error})`) : err(`machine sample failed: ${s.error}`);
  return ok(s.reason);
}
