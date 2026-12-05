import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { gatherFacts } from "../src/checks/gather.js";
import { runChecks } from "../src/checks/rules.js";
import type { HiveConfig } from "../src/shared/config.js";
import { loadMachine } from "../src/config/load.js";
import type { FakeIo } from "../src/io/fake.js";
import { GhAs } from "../src/io/ghas.js";
import { writeJson } from "../src/io/types.js";
import type { Live } from "../src/resolve.js";
import { pace, paceLimits, type UsageRead } from "../src/pace.js";
import { ok } from "../src/result.js";
import { BETWEEN_PASSES_MS, buildPrompt, configDirEnv, fingerprint, markDone, readSession, runSessionLoop, sessionFiles, sessionLauncher, SHORT_PASS_MAX, type LoopOptions } from "../src/session.js";
import { supervise } from "../src/supervise.js";
import { HIVE, P, PROJ, hiveFiles, world } from "./helpers.js";

const hive: HiveConfig = {
  id: HIVE,
  settings: { name: "Acme", hubUrl: "https://h", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null },
  projects: [{ repo: PROJ, paused: false, ticketMaker: "suggestions", mergeMethod: "merge", rules: { tests: "run make check" } }],
  accounts: {},
};
const live: Live = { tm: { login: "bob", machineId: "m-2", since: 0 }, receivedAt: 0 };
const files = sessionFiles(P, HIVE, "alice");

/** run the loop for `passes` passes; `behave(passIndex, io, pid)` decides when and how each claude run ends */
const PLUGIN = "/rel/core/plugin";
const RULES = "# Claude Hive rules\n\nNever run gh pr merge.\n";

/** a release's plugin as the session runner needs it: rules, hooks, manifest and the compiled guard */
function installPlugin(io: FakeIo, dir = PLUGIN, skip?: string) {
  const files: Record<string, string> = {
    "rules/hive.md": RULES,
    "hooks/hooks.json": "{}",
    ".claude-plugin/plugin.json": "{}",
    "../dist/plugin/guard.js": "",
  };
  for (const [f, body] of Object.entries(files)) {
    if (f === skip) continue;
    const path = join(dir, f);
    io.mkdirp(dirname(path));
    io.writeFile(path, body);
  }
}

async function loop(io: FakeIo, passes: number, behave: (n: number, elapsedMs: number, end: (code: number) => void) => void, over: Partial<LoopOptions> = {}, atStart?: (end: (code: number) => void) => void) {
  if (!io.exists(join(PLUGIN, "rules/hive.md")) && !over.pluginDir) installPlugin(io);
  let n = -1;
  let started = 0;
  io.onSleep = () => {
    const last = io.spawned[io.spawned.length - 1];
    if (!last || !io.procs.has(last.pid)) return;
    behave(n, io.now() - started, (code) => io.exits.get(last.pid)?.(code));
  };
  const origStart = io.start;
  io.start = (cmd, args, opts) => {
    n++;
    started = io.now();
    const r = origStart(cmd, args, opts);
    // claude exiting the moment it starts (CLI broke, 401)
    if (atStart && r.ok) atStart((code) => io.exits.get(r.value.pid)?.(code));
    return r;
  };
  await runSessionLoop(io, P, {
    hive: HIVE,
    login: "alice",
    cwd: P.hive(HIVE),
    claudeConfigDir: "~/.claude-alice",
    pluginDir: "/rel/core/plugin",
    cliCmd: ["/node", "/rel/core/dist/cli.js"],
    gh: new GhAs(io),
    log: () => {},
    current: () => ({ hive, live, why: null }),
    maxPasses: passes,
    ...over,
  });
}

describe("session runner", () => {
  it("runs claude headless as the account, in the hive folder, without inherited CLAUDE* settings", async () => {
    const io = world();
    await loop(io, 1, (_n, t, end) => t >= 5 * 60_000 && end(0));
    const s = io.spawned[0]!;
    expect(s.cmd).toBe("claude");
    expect(s.args).toEqual(["-p", "Start your pass now.", "--append-system-prompt-file", files.prompt, "--plugin-dir", "/rel/core/plugin", "--dangerously-skip-permissions"]);
    expect(s.cwd).toBe(P.hive(HIVE));
    expect(s.env).toMatchObject({ GH_TOKEN: "tok-alice", CLAUDE_CONFIG_DIR: "/home/me/.claude-alice" });
    expect(readSession(io, files)).toMatchObject({ short: 0, crashLoop: false, last: { code: 0, why: null } });
  });

  // 2026-12-04: CLAUDE_CONFIG_DIR=~/.claude made claude look for another keychain entry: "Not logged in"
  it("leaves CLAUDE_CONFIG_DIR unset for the default ~/.claude, so claude finds its own login", () => {
    const io = world();
    expect(configDirEnv(io, "~/.claude")).toEqual({});
    expect(configDirEnv(io, "/home/me/.claude/")).toEqual({});
    expect(configDirEnv(io, "~/.claude-alice")).toEqual({ CLAUDE_CONFIG_DIR: "/home/me/.claude-alice" });
  });

  it("counts a pass that exits at once without saying it worked, backs off, and flags a crash loop at 3", async () => {
    const io = world();
    await loop(io, SHORT_PASS_MAX, () => {}, {}, (end) => end(1));
    const s = readSession(io, files);
    expect(s.short).toBe(SHORT_PASS_MAX);
    expect(s.crashLoop).toBe(true);
    expect(s.backoffMs).toBeGreaterThan(BETWEEN_PASSES_MS);
  });

  it("a short idle pass that ran `hive pass-done` is healthy (2026-12-02)", async () => {
    const io = world();
    await loop(io, 2, () => {}, {}, (end) => {
      markDone(io, P, HIVE, "alice");
      end(0);
    });
    expect(readSession(io, files)).toMatchObject({ short: 0, crashLoop: false });
  });

  it("ends a pass at the 2 h cap and kills its whole group; that is not a crash", async () => {
    const io = world();
    await loop(io, 1, () => {});
    expect(io.killed.length).toBe(1);
    expect(readSession(io, files).last).toMatchObject({ why: "pass reached the 2 h cap", seconds: 7200 });
    expect(readSession(io, files).short).toBe(0);
  });

  it("ends a pass when its prompt changes (the TM role moved to this account)", async () => {
    const io = world();
    let role = live;
    await loop(io, 1, (_n, t) => {
      if (t >= 10 * 60_000) role = { ...live, tm: { login: "alice", machineId: "m-1", since: 1 } };
    }, { current: () => ({ hive, live: role, why: null }) });
    expect(readSession(io, files).last?.why).toBe("the hive's rules, config or role changed");
  });

  it("runs nothing while paused or without the hub's live state, and says why", async () => {
    const io = world();
    let ticks = 0;
    io.onSleep = () => {
      if (++ticks > 3) throw new Error("stop");
    };
    await expect(
      runSessionLoop(io, P, {
        hive: HIVE, login: "alice", cwd: "/", claudeConfigDir: "~", pluginDir: "/p", cliCmd: ["hive"], gh: new GhAs(io), log: () => {},
        current: () => ({ hive, live: null, why: "no live state from the hub" }),
      }),
    ).rejects.toThrow("stop");
    expect(io.spawned).toEqual([]);
    expect(readSession(io, files).idleWhy).toBe("no live state from the hub");
  });

  it("the prompt is the hive rules first, then the role, the projects in order, the project rules, the accounts and the done command", () => {
    const withAccounts: HiveConfig = {
      ...hive,
      accounts: { bob: { succession: 1, paused: false, maxWorkers: 2, limits: {} }, alice: { succession: 2, paused: true, maxWorkers: null, limits: {} } },
    };
    const tm = buildPrompt({ login: "bob", hive: withAccounts, live, doneCmd: "hive pass-done x bob", rules: RULES });
    expect(tm.startsWith("# Claude Hive rules")).toBe(true);
    expect(tm.indexOf("Never run gh pr merge")).toBeLessThan(tm.indexOf("# This pass"));
    expect(tm).toContain("Your role this pass: triagemaster");
    expect(tm).toContain(`config repo ${HIVE}`);
    expect(tm).toContain(`1. ${PROJ}, ticket-maker mode suggestions`);
    expect(tm).toContain("tests: run make check");
    expect(tm).toContain("Your max workers: 2.");
    expect(tm).toContain("- alice: paused (assign nothing)");
    expect(tm).toContain("- bob: max workers 2; usage not reported yet (unknown)");
    expect(tm).toContain("`hive pass-done x bob`");
    expect(tm).toContain("never use AskUserQuestion");
    expect(buildPrompt({ login: "alice", hive, live, doneCmd: "d", rules: RULES })).toContain("Your role this pass: developer");
  });

  it("#333: the max workers is pace's for this account, and each account line carries its usage words", () => {
    const withAccounts: HiveConfig = { ...hive, accounts: { bob: { succession: 1, paused: false, maxWorkers: 2, limits: {} }, carol: { succession: 2, paused: false, maxWorkers: null, limits: {} } } };
    const now = Date.UTC(2026, 11, 4, 12);
    const usage = (u5: number, u7: number): UsageRead => ({ ok: true, error: null, snapshot: { at: now, fiveHour: { usedPct: u5, resetsAt: now + 150 * 60_000 }, weekly: { usedPct: u7, resetsAt: now + 96 * 3600_000 } } });
    const entry = (u: UsageRead, maxWorkers: number) => ({ usage: u, pace: pace({ now, usage: u, limits: { ...paceLimits(undefined), maxWorkers }, ready: 1, throttle: ok(null) }) });
    const tm = buildPrompt({ login: "bob", hive: withAccounts, live, doneCmd: "d", rules: RULES, usage: { bob: entry(usage(95, 33), 2) } });
    // bob is at his 5-hour stop: no new workers, whatever accounts/bob.json says
    expect(tm).toContain("Your max workers: 0.");
    expect(tm).toContain("- bob: max workers 2; weekly headroom ~60%, at its 5-hour stop");
    expect(tm).toContain("- carol: max workers 3; usage not reported yet (unknown)");
  });

  it("#352 review: a stale snapshot's prompt does not change as it ages, so it does not end every pass", () => {
    const withAccounts: HiveConfig = { ...hive, accounts: { bob: { succession: 1, paused: false, maxWorkers: 2, limits: {} } } };
    const at = Date.UTC(2026, 11, 4, 12);
    const u: UsageRead = { ok: true, error: null, snapshot: { at, fiveHour: { usedPct: 20, resetsAt: at + 150 * 60_000 }, weekly: { usedPct: 33, resetsAt: at + 96 * 3600_000 } } };
    const promptAt = (now: number) =>
      buildPrompt({ login: "bob", hive: withAccounts, live, doneCmd: "d", rules: RULES, usage: { bob: { usage: u, pace: pace({ now, usage: u, limits: { ...paceLimits(undefined), maxWorkers: 2 }, ready: 1, throttle: ok(null) }) } } });
    const p30 = promptAt(at + 30 * 60_000);
    expect(p30).toContain("- bob: max workers 2; usage unknown (stale), no stop");
    for (const min of [31, 45, 59, 60, 61, 130]) expect(fingerprint(promptAt(at + min * 60_000))).toBe(fingerprint(p30));
  });

  it("runs no pass without the plugin's rules or its guard, and says why", async () => {
    for (const missing of ["rules/hive.md", "../dist/plugin/guard.js", "hooks/hooks.json"]) {
      const io = world();
      installPlugin(io, "/other/plugin", missing);
      await loop(io, 0, () => {}, { pluginDir: "/other/plugin", maxPasses: undefined, current: (() => { let k = 0; return () => { if (++k > 2) throw new Error("stop"); return { hive, live, why: null }; }; })() }).catch(() => {});
      expect(io.spawned).toEqual([]);
      expect(readSession(io, files).idleWhy).toMatch(missing === "rules/hive.md" ? /hive rules cannot be read/ : /the hive plugin has no/);
    }
  });

  it("an empty rules file is no rules", async () => {
    const io = world();
    installPlugin(io, "/other/plugin");
    io.writeFile("/other/plugin/rules/hive.md", "  \n");
    await loop(io, 0, () => {}, { pluginDir: "/other/plugin", maxPasses: undefined, current: (() => { let k = 0; return () => { if (++k > 2) throw new Error("stop"); return { hive, live, why: null }; }; })() }).catch(() => {});
    expect(io.spawned).toEqual([]);
    expect(readSession(io, files).idleWhy).toMatch(/is empty/);
  });

  it("a rules change ends the pass, so a session never works on old rules", async () => {
    const io = world();
    let changed = false;
    await loop(io, 1, (_n, t) => {
      if (t >= 3 * 60_000 && !changed) {
        changed = true;
        io.writeFile(join(PLUGIN, "rules/hive.md"), RULES + "\nA new rule.\n");
      }
    });
    expect(readSession(io, files).last?.why).toBe("the hive's rules, config or role changed");
  });
});

describe("session launcher and A04", () => {
  const machine = { version: 1 as const, machineId: "m-1", accounts: [{ login: "alice", claudeConfigDir: "~", hives: [HIVE] }] };
  const launch = sessionLauncher("/node", "/cli.js");

  it("one runner per unpaused account the hub has assigned to this machine, none without live state", () => {
    const here: Live = { ...live, assignments: [{ login: "Alice", machineId: "m-1" }] };
    expect(launch({ machine, hive, live: null, paths: P, accounts: ["alice"] })).toEqual([]);
    expect(launch({ machine, hive, live: here, paths: P, accounts: ["alice"] }).map((c) => c.args)).toEqual([["/cli.js", "session", HIVE, "alice"]]);
    const paused = { ...hive, accounts: { alice: { succession: 1, paused: true, maxWorkers: null, limits: {} } } };
    expect(launch({ machine, hive: paused, live: here, paths: P, accounts: ["alice"] })).toEqual([]);
  });

  it("no runner for an account the hub has not assigned here: not yet claimed, or live on another machine", () => {
    expect(launch({ machine, hive, live, paths: P, accounts: ["alice"] })).toEqual([]);
    const elsewhere: Live = { ...live, assignments: [{ login: "alice", machineId: "m-2" }] };
    expect(launch({ machine, hive, live: elsewhere, paths: P, accounts: ["alice"] })).toEqual([]);
  });

  async function a04(setup: (io: FakeIo) => void) {
    const io = world(hiveFiles());
    writeJson(io, P.live(HIVE), live);
    setup(io);
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", { node: "/n", cli: "/c", logFile: "/l" }));
    return rs.find((x) => x.id === "A04")!;
  }

  it("A04 FAILs when the runner is down or crash-looping, PASSes when it runs", async () => {
    expect((await a04(() => {})).status).toBe("FAIL");
    expect((await a04((io) => supervise(io, P, [{ id: `session:${HIVE}:alice`, kind: "session", hive: HIVE, cmd: "n", args: [] }]))).status).toBe("PASS");
    const loopFail = await a04((io) => {
      supervise(io, P, [{ id: `session:${HIVE}:alice`, kind: "session", hive: HIVE, cmd: "n", args: [] }]);
      writeJson(io, files.state, { passStartedAt: null, short: 3, crashLoop: true, backoffMs: 0, last: null, idleWhy: null });
    });
    expect(loopFail).toMatchObject({ status: "FAIL", detail: expect.stringContaining("3 short passes") });
  });
});
