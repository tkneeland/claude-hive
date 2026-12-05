// The checks the foundation owns (spec section 8). Each is pure. Later modules add theirs to CHECKS.
import { bootTargetMatches } from "../boot.js";
import type { Result } from "../result.js";
import { usageCheck } from "../usage.js";
import type { CheckResult, Facts, HiveFacts, ProjectFacts, Status } from "./types.js";

export const CONFIG_STALE_MS = 5 * 60_000;
export const GATE_LABELS = ["review-passed", "review-blocked", "conflict-risk"];

const r = (id: string, scope: string, status: Status, detail: string): CheckResult => ({ id, scope, status, detail });
const unknown = (id: string, scope: string, x: { ok: false; error: string }) => r(id, scope, "UNKNOWN", x.error);
const age = (ms: number) => (ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

type MachineCheck = (f: Facts) => CheckResult[];
type HiveCheck = (f: Facts, h: HiveFacts) => CheckResult[];
type ProjectCheck = (f: Facts, h: HiveFacts, p: ProjectFacts) => CheckResult[];

const M01: MachineCheck = (f) => {
  if (!f.boot.ok) return [unknown("M01", "machine", f.boot)];
  const e = f.boot.value;
  if (e.length === 0) return [r("M01", "machine", "FAIL", "no boot entry: the daemon will not start after a reboot")];
  if (e.length > 1) return [r("M01", "machine", "FAIL", `${e.length} boot entries: ${e.map((x) => x.where).join(", ")}`)];
  const one = e[0]!;
  if (!one.active) return [r("M01", "machine", "FAIL", `${one.where} exists but is not registered with the OS`)];
  if (!bootTargetMatches(one, f.bootTarget)) return [r("M01", "machine", "FAIL", `${one.where} runs "${one.command}", not this release`)];
  return [r("M01", "machine", "PASS", one.where)];
};

const M02: MachineCheck = (f) => {
  if (!f.daemons.ok) return [unknown("M02", "machine", f.daemons)];
  const d = f.daemons.value;
  if (d.length === 0) return [r("M02", "machine", "FAIL", "no daemon is running")];
  if (d.length > 1) return [r("M02", "machine", "FAIL", `${d.length} daemons running: pids ${d.join(", ")}`)];
  if (f.daemonPid !== d[0]) return [r("M02", "machine", "FAIL", `daemon pid ${d[0]} is not the one in daemon.pid (${f.daemonPid ?? "none"})`)];
  return [r("M02", "machine", "PASS", `pid ${d[0]}`)];
};

const M03: MachineCheck = (f) => {
  if (!f.remnants.ok) return [unknown("M03", "machine", f.remnants)];
  const n = f.remnants.value;
  return n.length
    ? [r("M03", "machine", "FAIL", `${n.length} old-system remnant(s): ${n.slice(0, 5).join("; ")}${n.length > 5 ? "; …" : ""}`)]
    : [r("M03", "machine", "PASS", "none")];
};

const M04: MachineCheck = (f) => {
  if (!f.machine.ok) return [];
  return f.machine.value.accounts.map((a) => {
    const scope = `account:${a.login}`;
    if (!f.ghLogins.ok) return unknown("M04", scope, f.ghLogins);
    return f.ghLogins.value.some((l) => l.toLowerCase() === a.login.toLowerCase())
      ? r("M04", scope, "PASS", "gh signed in")
      : r("M04", scope, "FAIL", `gh is not signed in as ${a.login}: run \`gh auth login\` as that account`);
  });
};

const M05: MachineCheck = (f) =>
  f.hives.map((h) => {
    const scope = `hive:${h.id}`;
    if (!h.config.ok) return r("M05", scope, "UNKNOWN", "config unreadable (see H03)");
    const pin = h.config.value.settings.release;
    return pin === f.release ? r("M05", scope, "PASS", pin) : r("M05", scope, "FAIL", `this machine runs ${f.release}; the hive is pinned to ${pin}`);
  });

const M06: MachineCheck = (f) => {
  const loops = f.children.filter((c) => c.crashLoop);
  return loops.length
    ? [r("M06", "machine", "FAIL", `crash loop: ${loops.map((c) => c.id).join(", ")}`)]
    : [r("M06", "machine", "PASS", `${f.children.length} children`)];
};

const A06: MachineCheck = (f) => {
  if (!f.machine.ok) return [r("A06", "machine", "UNKNOWN", f.machine.error)];
  return f.machine.value.accounts.map((a) =>
    a.hives.length <= 1
      ? r("A06", `account:${a.login}`, "PASS", a.hives[0] ?? "no hive")
      : r("A06", `account:${a.login}`, "FAIL", `serves ${a.hives.length} hives, but multi-hive is not switched on yet; only ${a.hives[0]} is served`),
  );
};

const H01: HiveCheck = (f, h) => {
  const scope = `hive:${h.id}`;
  const s = h.sync;
  if (!s || s.fetchedAt === null) return [r("H01", scope, "FAIL", `config repo never fetched${s?.error ? `: ${s.error}` : ""}`)];
  const old = f.now - s.fetchedAt;
  if (s.error) return [r("H01", scope, "FAIL", `last fetch failed (${s.error}); last good fetch ${age(old)} ago`)];
  return old > CONFIG_STALE_MS ? [r("H01", scope, "FAIL", `last fetch ${age(old)} ago`)] : [r("H01", scope, "PASS", `at ${s.head?.slice(0, 7)}, fetched ${age(old)} ago`)];
};

const H03: HiveCheck = (_f, h) => [
  h.config.ok ? r("H03", `hive:${h.id}`, "PASS", `${h.config.value.projects.length} projects`) : r("H03", `hive:${h.id}`, "FAIL", h.config.error),
];

const H04: HiveCheck = (_f, h) => {
  const scope = `hive:${h.id}`;
  if (!h.config.ok || !h.releaseTag) return [r("H04", scope, "UNKNOWN", "config unreadable (see H03)")];
  if (!h.releaseTag.ok) return [unknown("H04", scope, h.releaseTag)];
  const pin = h.config.value.settings.release;
  return [h.releaseTag.value ? r("H04", scope, "PASS", pin) : r("H04", scope, "FAIL", `release ${pin} is not a tag of Claude Hive`)];
};

const A01: HiveCheck = (_f, h) =>
  h.accounts.map((a) => {
    const m = h.member[a];
    const scope = `account:${a}`;
    if (!m) return r("A01", scope, "UNKNOWN", "membership not checked");
    if (!m.ok) return unknown("A01", scope, m);
    return m.value ? r("A01", scope, "PASS", `member of ${h.id}`) : r("A01", scope, "FAIL", `${a} is not a collaborator on ${h.id}`);
  });

const A05: ProjectCheck = (_f, h, p) =>
  h.accounts.map((a) => {
    const scope = `project:${h.id}:${p.repo}`;
    const x: Result<boolean> | undefined = p.push[a];
    if (!x) return r("A05", scope, "UNKNOWN", `push access of ${a} not checked`);
    if (!x.ok) return r("A05", scope, "UNKNOWN", `${a}: ${x.error}`);
    return x.value ? r("A05", scope, "PASS", `${a} can push`) : r("A05", scope, "FAIL", `${a} cannot push to ${p.repo}`);
  });

const P01: ProjectCheck = (_f, h, p) => {
  const scope = `project:${h.id}:${p.repo}`;
  if (!p.checkout.ok) return [r("P01", scope, "FAIL", p.checkout.error)];
  const c = p.checkout.value;
  if (c.branch !== c.defaultBranch) return [r("P01", scope, "FAIL", `on "${c.branch || "(detached)"}", not ${c.defaultBranch}`)];
  if (!c.clean) return [r("P01", scope, "FAIL", "uncommitted changes in the main checkout")];
  if (c.head !== c.remoteHead) return [r("P01", scope, "FAIL", `at ${c.head.slice(0, 7)}, remote is ${c.remoteHead.slice(0, 7)}`)];
  return [r("P01", scope, "PASS", `${c.defaultBranch} at ${c.head.slice(0, 7)}`)];
};

const P03: ProjectCheck = (_f, h, p) => {
  const scope = `project:${h.id}:${p.repo}`;
  if (!p.labels.ok) return [unknown("P03", scope, p.labels)];
  const have = new Set(p.labels.value);
  const missing = GATE_LABELS.filter((l) => !have.has(l));
  return [missing.length ? r("P03", scope, "FAIL", `missing labels: ${missing.join(", ")}`) : r("P03", scope, "PASS", "gate labels present")];
};

export const GATE_WAIT_MS = 2 * 3600_000;
/** labels that mean the gate has spoken, or a person is holding the PR */
export const GATE_DONE_LABELS = ["review-passed", "review-blocked", "hold"];

const P06: ProjectCheck = (_f, h, p) => {
  const scope = `project:${h.id}:${p.repo}`;
  if (!p.tracker.ok) return [unknown("P06", scope, p.tracker)];
  const t = p.tracker.value;
  const st = t.mainState;
  if (st === "FAILURE" || st === "ERROR") return [r("P06", scope, "FAIL", `${t.defaultBranch} is red at ${t.mainSha.slice(0, 7)}`)];
  return [r("P06", scope, "PASS", st ? `${t.defaultBranch} ${st.toLowerCase()}` : `${t.defaultBranch} has no checks`)];
};

const P07: ProjectCheck = (f, h, p) => {
  const scope = `project:${h.id}:${p.repo}`;
  if (!p.tracker.ok) return [unknown("P07", scope, p.tracker)];
  const waiting = p.tracker.value.prs.filter(
    (pr) =>
      !pr.isDraft &&
      !pr.author.endsWith("[bot]") &&
      !pr.labels.some((l) => GATE_DONE_LABELS.includes(l)) &&
      f.now - Date.parse(pr.createdAt) > GATE_WAIT_MS,
  );
  return [
    waiting.length
      ? r("P07", scope, "FAIL", `waiting on the review gate over 2 h: ${waiting.map((x) => `#${x.number}`).join(", ")}`)
      : r("P07", scope, "PASS", `${p.tracker.value.prs.length} open PRs`),
  ];
};

const P02: ProjectCheck = (f, h, p) => {
  const scope = `project:${h.id}:${p.repo}`;
  const id = `merger:${h.id}:${p.repo}`;
  const running = f.aliveChildren.filter((c) => c === id).length;
  if (!h.live) return [r("P02", scope, "UNKNOWN", "no live state from the hub, so no TM is known and nothing merges")];
  const tm = h.live.tm;
  if (!tm) return [r("P02", scope, "FAIL", "the hub has no TM for this hive, so nothing merges")];
  const paused = h.config.ok && h.config.value.projects.find((x) => x.repo === p.repo)?.paused;
  if (tm.machineId !== f.machineId || paused)
    return [running ? r("P02", scope, "FAIL", "a merger runs here but this machine is not the TM's (or the project is paused)") : r("P02", scope, "PASS", paused ? "paused" : `merged on ${tm.login}'s machine`)];
  return [running === 1 ? r("P02", scope, "PASS", `merger running as ${tm.login}`) : r("P02", scope, "FAIL", `this is the TM's machine but ${running} mergers run for it`)];
};

const A04: HiveCheck = (f, h) =>
  h.accounts.map((a) => {
    const scope = `account:${a}`;
    if (!h.config.ok) return r("A04", scope, "UNKNOWN", "config unreadable (see H03)");
    if (h.config.value.accounts[a]?.paused) return r("A04", scope, "PASS", "paused");
    if (!h.live) return r("A04", scope, "UNKNOWN", "no live state from the hub, so no session runs");
    const s = h.sessions[a];
    if (s?.crashLoop) return r("A04", scope, "FAIL", `claude exits at once: ${s.short} short passes in a row (see logs/session.*.log)`);
    const alive = f.aliveChildren.includes(`session:${h.id}:${a}`);
    if (!alive) return r("A04", scope, "FAIL", "its session runner is not running");
    return r("A04", scope, "PASS", s?.passStartedAt ? "in a pass" : (s?.idleWhy ?? "running"));
  });

/** A03 (#333): the usage snapshot is under 30 min old; missing or unreadable is UNKNOWN */
const A03: MachineCheck = (f) => (f.machine.ok ? f.machine.value.accounts.map((a) => usageCheck(a.login, f.usage[a.login], f.now)) : []);

export const MACHINE_CHECKS: MachineCheck[] = [M01, M02, M03, M04, M05, M06, A03, A06];
export const HIVE_CHECKS: HiveCheck[] = [H01, H03, H04, A01, A04];
export const PROJECT_CHECKS: ProjectCheck[] = [P01, P02, P03, A05, P06, P07];

export function runChecks(f: Facts): CheckResult[] {
  const out: CheckResult[] = [];
  for (const c of MACHINE_CHECKS) out.push(...c(f));
  for (const h of f.hives) {
    for (const c of HIVE_CHECKS) out.push(...c(f, h));
    for (const p of h.projects) for (const c of PROJECT_CHECKS) out.push(...c(f, h, p));
  }
  return out;
}
