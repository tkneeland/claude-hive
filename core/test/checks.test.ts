import { describe, expect, it } from "vitest";
import { gatherFacts, ghLoginsFrom, isDaemonCommand } from "../src/checks/gather.js";
import { runChecks } from "../src/checks/rules.js";
import type { CheckResult } from "../src/checks/types.js";
import { loadMachine, syncConfig } from "../src/config/load.js";
import { tick } from "../src/daemon.js";
import { out } from "../src/io/fake.js";
import { reconcileCheckouts } from "../src/reconcile.js";
import { resolve } from "../src/resolve.js";
import { loadHive } from "../src/config/load.js";
import { ok } from "../src/result.js";
import { supervise } from "../src/supervise.js";
import { refreshUsage } from "../src/usage.js";
import { HIVE, P, PROJ, hiveFiles, world } from "./helpers.js";

const target = { node: "/usr/bin/node", cli: "/home/me/.claude-hive/releases/v2.0.0/core/dist/cli.js", logFile: "/l" };
const plist = `/home/me/Library/LaunchAgents/dev.claude-hive.daemon.plist`;
const plistText = `<plist><dict><key>Label</key><string>dev.claude-hive.daemon</string><array><string>${target.node}</string><string>${target.cli}</string><string>daemon</string></array></dict></plist>`;

/** a fully healthy machine: boot entry, one daemon, project cloned, config fresh */
async function healthy() {
  const io = world({ ...hiveFiles(), [plist]: plistText, [P.daemonPid]: "4242" });
  io.procs.set(4242, { pid: 4242, ppid: 1, command: `${target.node} ${target.cli} daemon` });
  await syncConfig(io, P, HIVE);
  // the hub says another machine is the TM's, so no merger belongs here
  io.writeFile(P.live(HIVE), JSON.stringify({ tm: { login: "bob", machineId: "m-2", since: 0 }, receivedAt: 0 }));
  const m = loadMachine(io, P);
  if (!m.ok) throw new Error(m.error);
  await reconcileCheckouts(io, resolve(m.value, new Map([[HIVE, loadHive(io, P, HIVE)]]), new Map(), [], P));
  // the account's session runner is up
  supervise(io, P, [{ id: `session:${HIVE}:alice`, kind: "session", hive: HIVE, cmd: "node", args: [] }]);
  // the daemon has read the account's usage (A03)
  await refreshUsage(io, P, m.value.accounts[0]!);
  return io;
}

const byId = (rs: CheckResult[], id: string) => rs.filter((r) => r.id === id);

describe("checks", () => {
  it("all pass on a healthy machine", async () => {
    const io = await healthy();
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target));
    expect(rs.filter((r) => r.status !== "PASS")).toEqual([]);
    expect(new Set(rs.map((r) => r.id))).toEqual(new Set(["M01", "M02", "M03", "M04", "M05", "M06", "A03", "A06", "H01", "H03", "H04", "A01", "A04", "P01", "P02", "P03", "A05", "P06", "P07"]));
  });

  it("M02 counts node running cli.js daemon, not a shell or a grep that mentions it", () => {
    expect(isDaemonCommand("/usr/local/bin/node /home/me/.claude-hive/releases/v2.0.0/core/dist/cli.js daemon")).toBe(true);
    expect(isDaemonCommand("node dist/cli.js daemon --once --coexist-with-old-system")).toBe(true);
    expect(isDaemonCommand('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\.claude-hive\\releases\\v2.0.0\\core\\dist\\cli.js" daemon')).toBe(true);
    expect(isDaemonCommand('/bin/zsh -c cd core && node dist/cli.js daemon --once 2>&1 | tail -5')).toBe(false);
    expect(isDaemonCommand("grep cli.js daemon")).toBe(false);
    expect(isDaemonCommand("node dist/cli.js daemons")).toBe(false);
    expect(isDaemonCommand("node dist/cli.js status")).toBe(false);
  });

  it("M01 fails with no boot entry; M02 with no daemon", async () => {
    const io = await healthy();
    io.files.delete(plist);
    io.procs.clear();
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target));
    expect(byId(rs, "M01")[0]!.status).toBe("FAIL");
    expect(byId(rs, "M02")[0]!.status).toBe("FAIL");
  });

  it("M03 fails on any remnant and is UNKNOWN when the scan cannot run", async () => {
    const io = await healthy();
    io.procs.set(7, { pid: 7, ppid: 1, command: "bash /x/tools/agents/hive-beacon.sh" });
    expect(byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "M03")[0]!.status).toBe("FAIL");
    io.on("launchctl list", { ok: false, error: "boom" });
    expect(byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "M03")[0]!.status).toBe("UNKNOWN");
  });

  it("M05 fails when the machine runs another release than the pin", async () => {
    const io = await healthy();
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "dev@abc", target));
    expect(byId(rs, "M05")[0]).toMatchObject({ status: "FAIL", detail: expect.stringContaining("pinned to v2.0.0") });
  });

  it("H01 fails when the config repo has not been fetched for over 5 minutes", async () => {
    const io = await healthy();
    io.setNow(io.now() + 6 * 60_000);
    expect(byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "H01")[0]!.status).toBe("FAIL");
  });

  it("A01 fails when the account is not a collaborator; an API outage is UNKNOWN, not PASS", async () => {
    const io = await healthy();
    io.on(`gh api repos/${HIVE}`, out("", 1, "gh: Not Found (HTTP 404)"));
    expect(byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "A01")[0]!.status).toBe("FAIL");
    io.on(`gh api repos/${HIVE}`, out("", 1, "error connecting to api.github.com"));
    expect(byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "A01")[0]!.status).toBe("UNKNOWN");
  });

  it("P01 fails for a missing or dirty checkout; P03 lists missing gate labels", async () => {
    const io = await healthy();
    io.on(`git -C ${P.project(HIVE, PROJ)} status`, out(" M src/x.ts\n"));
    io.on(`gh api repos/${PROJ}/labels`, out("bug\n"));
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target));
    expect(byId(rs, "P01")[0]!.detail).toContain("uncommitted");
    expect(byId(rs, "P03")[0]!.detail).toContain("review-passed, review-blocked, conflict-risk");
    io.remove(P.project(HIVE, PROJ));
    expect(byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "P01")[0]!.status).toBe("FAIL");
  });

  it("reads gh logins from both gh auth status formats", () => {
    expect(ghLoginsFrom("✓ Logged in to github.com account alice (keyring)\n✓ Logged in to github.com as bob (oauth)")).toEqual(["alice", "bob"]);
  });
});

describe("daemon tick", () => {
  const opts = { release: "v2.0.0", bootTarget: target, launchers: [], coexist: false };

  it("heals a deleted checkout: P01 FAILs, the next tick clones it back", async () => {
    const io = await healthy();
    io.remove(P.project(HIVE, PROJ));
    const facts = await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target);
    expect(byId(runChecks(facts), "P01")[0]!.status).toBe("FAIL");
    const s = await tick(io, P, opts);
    expect(s.actions).toContain(`cloned ${PROJ}`);
    expect(byId(s.results, "P01")[0]!.status).toBe("PASS");
  });

  it("does nothing while the old system is on the machine, and says why", async () => {
    const io = await healthy();
    io.remove(P.project(HIVE, PROJ));
    io.mkdirp("/home/me/.claude/hive");
    const s = await tick(io, P, opts);
    expect(s.actions).toEqual([]);
    expect(byId(s.results, "D01")[0]!.status).toBe("FAIL");
    expect(byId(s.results, "M03")[0]!.status).toBe("FAIL");
    const co = await tick(io, P, { ...opts, coexist: true });
    expect(co.actions).toContain(`cloned ${PROJ}`);
    expect(byId(co.results, "M03")[0]!.status).toBe("FAIL");
  });

  it("a broken config stops all action for that hive but still reports", async () => {
    const io = await healthy();
    io.on(`git -C ${P.config(HIVE)} reset`, (args) => {
      io.writeFile(`${P.config(HIVE)}/projects.json`, "[{]");
      return out("");
    });
    const s = await tick(io, P, opts);
    expect(byId(s.results, "H03")[0]!.status).toBe("FAIL");
    expect(s.actions).toEqual([]);
  });

  it("a failed hub report is a FAIL in the tick", async () => {
    const io = await healthy();
    const s = await tick(io, P, { ...opts, report: async () => ({ ok: false, error: "hub down" }) });
    expect(byId(s.results, "H02")[0]).toMatchObject({ status: "FAIL" });
    void ok;
  });

  it("an upgrade problem is a D06 FAIL; a switched release asks for a restart", async () => {
    const io = await healthy();
    const failed = await tick(io, P, { ...opts, upgrade: async () => ({ action: null, problem: "upgrade to v2.0.1 failed", restart: false }) });
    expect(byId(failed.results, "D06")[0]).toMatchObject({ status: "FAIL", detail: "upgrade to v2.0.1 failed" });
    expect(failed.restart).toBe(false);
    const switched = await tick(io, P, { ...opts, upgrade: async () => ({ action: "switched to release v2.0.1; restarting", problem: null, restart: true }) });
    expect(switched.actions).toContain("switched to release v2.0.1; restarting");
    expect(switched.restart).toBe(true);
  });
});
