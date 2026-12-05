// The tick loop (spec module 7): load → resolve → reconcile → check → report, every 60 s. An exception that escapes a
// tick becomes a FAIL in that tick's status (check D00), never a silent restart.
import type { BootTarget } from "./boot.js";
import { gatherFacts } from "./checks/gather.js";
import { runChecks } from "./checks/rules.js";
import type { CheckResult } from "./checks/types.js";
import { loadHive, loadMachine, syncConfig } from "./config/load.js";
import type { HiveConfig, MachineConfig } from "./shared/config.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { reconcileCheckouts } from "./reconcile.js";
import { scanRemnants } from "./remnants.js";
import { resolve, servedHives, type Launcher, type Live } from "./resolve.js";
import { errorText, type Result } from "./result.js";
import { readChildren, stopAll, supervise } from "./supervise.js";
import { processFires, type FireRecord } from "./notify.js";
import type { UpgradeOutcome } from "./release.js";
import { tickThrottle } from "./throttle.js";
import { refreshUsage } from "./usage.js";

export const TICK_MS = 60_000;

export interface TickOptions {
  release: string;
  bootTarget: BootTarget;
  launchers: Launcher[];
  /** before cutover only: run next to the old system instead of refusing (M03 still FAILs) */
  coexist: boolean;
  /** the hub link (hublink.ts): opens this tick's connections before live state is read */
  hub?: { sync(machine: MachineConfig, configs: Map<string, Result<HiveConfig>>): Promise<void> };
  /** the hub's live state for a hive; null when there is none */
  live?: (hive: string) => Promise<Live | null>;
  report?: (status: TickStatus) => Promise<Result<void>>;
  /** the hub's `fire` message (#326) */
  fire?: (f: FireRecord) => Promise<Result<void>>;
  /** move to the hives' pinned release when it differs (release.ts); absent in tests that do not cover it */
  upgrade?: (configs: Map<string, Result<HiveConfig>>) => Promise<UpgradeOutcome>;
}

/** runDaemon's exit code after an upgrade switched the release: the boot manager (or cli.ts on Windows) starts it again */
export const RESTART_CODE = 75;

export interface TickStatus {
  at: number;
  release: string;
  actions: string[];
  results: CheckResult[];
  /** FIREs raised but not delivered yet (shown first by `hive status`) */
  undelivered: FireRecord[];
  /** the release was switched: stop the children and restart on the new one */
  restart?: boolean;
}

export async function tick(io: Io, p: Paths, o: TickOptions): Promise<TickStatus> {
  const at = io.now();
  const actions: string[] = [];
  const extra: CheckResult[] = [];
  const machine = loadMachine(io, p);
  const configs = new Map<string, Result<HiveConfig>>();

  const remnants = await scanRemnants(io);
  const blocked = !o.coexist && (!remnants.ok || remnants.value.length > 0);
  if (blocked)
    extra.push({
      id: "D01",
      scope: "machine",
      status: "FAIL",
      detail: "the daemon does nothing while the old system is on this machine (see M03); run `hive cutover`",
    });

  if (machine.ok && !blocked) {
    // usage snapshots and the machine throttle (#333): the daemon is their only producer; A03 and pace read them
    for (const a of machine.value.accounts) {
      const u = await refreshUsage(io, p, a);
      if (!u.ok) extra.push({ id: "D05", scope: `account:${a.login}`, status: "FAIL", detail: u.error });
      // a failed read keeps the last good numbers; A03 FAILs once they are 30 min old
      else if (u.value.error && u.value.attempted) actions.push(`usage ${a.login}: ${u.value.error}`);
    }
    const thr = await tickThrottle(io, p);
    if (!thr.ok) extra.push({ id: "D05", scope: "machine", status: "FAIL", detail: thr.error });
    else if (thr.value.error) actions.push(`throttle: ${thr.value.error}`);
    const live = new Map<string, Live | null>();
    for (const id of servedHives(machine.value).keys()) {
      await syncConfig(io, p, id);
      configs.set(id, loadHive(io, p, id));
    }
    if (o.hub) await o.hub.sync(machine.value, configs);
    for (const id of servedHives(machine.value).keys()) {
      const l = o.live ? await o.live(id) : null;
      live.set(id, l);
      if (l) {
        const w = writeJson(io, p.live(id), l);
        if (!w.ok) extra.push({ id: "D05", scope: `hive:${id}`, status: "FAIL", detail: `could not cache live state: ${w.error}` });
      }
    }
    const desired = resolve(machine.value, configs, live, o.launchers, p);
    const rec = await reconcileCheckouts(io, desired);
    actions.push(...rec.actions);
    for (const x of rec.problems) extra.push({ id: "D02", scope: `project:${x.scope}`, status: "FAIL", detail: x.error });
    // a hive whose config cannot be read keeps the children it had: a bad commit must not stop its merger and sessions
    // (spec section 4: the core keeps running on the last valid config); H03 FAILs meanwhile
    const frozen = new Set(desired.hives.filter((h) => !h.configOk).map((h) => h.id));
    const kept = readChildren(io, p).filter((c) => c.spec && frozen.has(c.spec.hive)).map((c) => c.spec!);
    const sup = supervise(io, p, [...desired.children, ...kept]);
    actions.push(...sup.started.map((s) => `started ${s}`), ...sup.stopped.map((s) => `stopped ${s}`));
    for (const x of sup.problems) extra.push({ id: "D03", scope: `child:${x.id}`, status: "FAIL", detail: x.error });
  }

  let restart = false;
  if (o.upgrade && machine.ok && !blocked && configs.size) {
    const u = await o.upgrade(configs);
    if (u.action) actions.push(u.action);
    if (u.problem) extra.push({ id: "D06", scope: "machine", status: "FAIL", detail: u.problem });
    restart = u.restart;
  }

  const facts = await gatherFacts(io, p, machine, o.release, o.bootTarget, configs.size ? configs : undefined);
  if (!machine.ok) extra.push({ id: "D04", scope: "machine", status: "FAIL", detail: machine.error });
  const status: TickStatus = { at, release: o.release, actions, results: [...extra, ...runChecks(facts)], undelivered: [], restart };
  let hubReachable = false;
  if (o.report) {
    const r = await o.report(status);
    hubReachable = r.ok;
    if (!r.ok) status.results.push({ id: "H02", scope: "machine", status: "FAIL", detail: `report to hub failed: ${r.error}` });
  } else status.results.push({ id: "H02", scope: "machine", status: "FAIL", detail: "no hub connection (the hub protocol, #326, is not wired in yet)" });
  const topics = new Map<string, string>();
  for (const [id, c] of configs) if (c.ok && c.value.settings.ntfyTopic) topics.set(id, c.value.settings.ntfyTopic);
  const topicFor = (scope: string) => {
    for (const [id, t] of topics) if (scope.startsWith(`hive:${id}`) || scope.startsWith(`project:${id}:`)) return t;
    return topics.values().next().value ?? null;
  };
  status.undelivered = await processFires(io, p, status.results, hubReachable, { hub: o.fire, ntfyTopic: topicFor });
  const w = writeJson(io, p.status, status);
  if (!w.ok) status.results.push({ id: "D05", scope: "machine", status: "FAIL", detail: `could not write status: ${w.error}` });
  return status;
}

/** a tick that threw: recorded as D00 so `hive status` and the hub see it */
export function crashedTick(io: Io, p: Paths, release: string, e: unknown): TickStatus {
  const status: TickStatus = { at: io.now(), release, actions: [], results: [{ id: "D00", scope: "machine", status: "FAIL", detail: `tick crashed: ${errorText(e)}` }], undelivered: [] };
  writeJson(io, p.status, status);
  return status;
}

/** take the single-daemon lock; an error if another live daemon holds it */
export function takeLock(io: Io, p: Paths): Result<void> {
  const held = readJson<number>(io, p.daemonPid);
  if (held.ok && typeof held.value === "number" && held.value !== io.pid && io.alive(held.value))
    return { ok: false, error: `another daemon is running (pid ${held.value})` };
  return writeJson(io, p.daemonPid, io.pid);
}

export async function runDaemon(io: Io, p: Paths, o: TickOptions & { once: boolean; log: (s: string) => void }): Promise<number> {
  const lock = takeLock(io, p);
  if (!lock.ok) {
    o.log(lock.error);
    return 1;
  }
  let stopping = false;
  const stop = () => {
    stopping = true;
    stopAll(io, p);
    io.remove(p.daemonPid);
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  while (!stopping) {
    let s: TickStatus;
    try {
      s = await tick(io, p, o);
    } catch (e) {
      s = crashedTick(io, p, o.release, e);
      // the crash itself must reach a person: the hub if it is wired in, else fires.log (no topic is known here)
      s.undelivered = await processFires(io, p, s.results, false, { hub: o.fire, ntfyTopic: () => null });
    }
    const bad = s.results.filter((r) => r.status !== "PASS");
    o.log(`tick: ${s.actions.length} actions, ${s.results.length - bad.length} pass, ${bad.length} not passing${bad.length ? ": " + bad.map((r) => `${r.id} ${r.scope}`).join(", ") : ""}`);
    if (s.restart) {
      // the new release starts its own children; these run the old code
      stopAll(io, p);
      io.remove(p.daemonPid);
      o.log("restarting on the new release");
      return RESTART_CODE;
    }
    if (o.once) break;
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
  if (o.once) io.remove(p.daemonPid);
  return 0;
}
