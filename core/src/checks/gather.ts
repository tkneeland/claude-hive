// Collect the facts the checks judge. All the I/O for checks happens here; rules.ts stays pure.
import { inspectBoot, type BootTarget } from "../boot.js";
import { loadHive, readConfigSync } from "../config/load.js";
import type { HiveConfig, MachineConfig } from "../shared/config.js";
import { checkoutState } from "../io/git.js";
import { readJson, type Io } from "../io/types.js";
import type { Paths } from "../paths.js";
import { scanRemnants } from "../remnants.js";
import { servedHives, type Live } from "../resolve.js";
import { GhAs } from "../io/ghas.js";
import { err, ok, type Result } from "../result.js";
import { readChildren } from "../supervise.js";
import { trackerFor } from "../tracker.js";
import { readSession, sessionFiles } from "../session.js";
import { readUsage } from "../usage.js";
import type { Facts, HiveFacts, ProjectFacts } from "./types.js";

/** where Claude Hive releases are tagged */
/**
 * a running daemon: node itself running `<…>/cli.js daemon`. A shell or tool whose command line merely mentions it
 * (`zsh -c "… node dist/cli.js daemon --once …"`, a grep) is not one (2026-12-04: a test run counted its own shell, M02).
 */
export const isDaemonCommand = (command: string) => /^("[^"]*node(\.exe)?"|\S*node(\.exe)?)\s+("[^"]*cli\.js"|\S*cli\.js)\s+daemon(\s|$)/i.test(command);

export const CLAUDE_HIVE_REPO = "tkneeland/claude-hive";

export function ghLoginsFrom(text: string): string[] {
  const logins = new Set<string>();
  for (const m of text.matchAll(/Logged in to \S+ (?:account|as) ([A-Za-z0-9-]+)/g)) if (m[1]) logins.add(m[1]);
  return [...logins];
}

export async function gatherFacts(
  io: Io,
  p: Paths,
  machine: Result<MachineConfig>,
  release: string,
  bootTarget: BootTarget,
  configs?: Map<string, Result<HiveConfig>>,
): Promise<Facts> {
  const gh = new GhAs(io);
  const [boot, procs, remnants, auth] = await Promise.all([inspectBoot(io), io.processes(), scanRemnants(io), io.run("gh", ["auth", "status"])]);
  const daemons: Result<number[]> = procs.ok ? ok(procs.value.filter((x) => isDaemonCommand(x.command)).map((x) => x.pid)) : procs;
  const pidFile = readJson<number>(io, p.daemonPid);
  const ghLogins: Result<string[]> = auth.ok ? ok(ghLoginsFrom(auth.value.stdout + auth.value.stderr)) : auth;

  const children = readChildren(io, p);
  const hives: HiveFacts[] = [];
  if (machine.ok)
    for (const [id, accounts] of servedHives(machine.value)) {
      const config = configs?.get(id) ?? loadHive(io, p, id);
      const member: HiveFacts["member"] = {};
      for (const a of accounts) member[a] = await gh.visible(a, `repos/${id}`);
      const releaseTag = config.ok ? await gh.visible(accounts[0] ?? null, `repos/${CLAUDE_HIVE_REPO}/git/ref/tags/${config.value.settings.release}`) : null;
      const projects: ProjectFacts[] = [];
      const snap = config.ok ? await trackerFor(io, p, id, config.value.projects.map((x) => x.repo), accounts[0] ?? null) : null;
      if (config.ok)
        for (const proj of config.value.projects) {
          const push: ProjectFacts["push"] = {};
          for (const a of accounts) push[a] = await gh.visible(a, `repos/${proj.repo}`, ".permissions.push");
          const labelsRaw = await gh.api(accounts[0] ?? null, `repos/${proj.repo}/labels`, "--paginate", "--jq", ".[].name");
          projects.push({
            repo: proj.repo,
            checkout: await checkoutState(io, p.project(id, proj.repo)),
            labels: labelsRaw.ok ? ok(labelsRaw.value.split("\n").filter(Boolean)) : labelsRaw,
            push,
            tracker: snap?.projects[proj.repo] ?? err(`${proj.repo} missing from the tracker snapshot`),
          });
        }
      const live = readJson<Live>(io, p.live(id));
      const sessions: HiveFacts["sessions"] = {};
      for (const a of accounts) sessions[a] = readSession(io, sessionFiles(p, id, a));
      hives.push({ id, accounts, sync: readConfigSync(io, p, id), config, member, releaseTag, projects, live: live.ok ? live.value : null, sessions });
    }

  return {
    now: io.now(),
    machine,
    release,
    bootTarget,
    boot,
    daemons,
    daemonPid: pidFile.ok && typeof pidFile.value === "number" ? pidFile.value : null,
    remnants,
    ghLogins,
    children,
    aliveChildren: children.filter((c) => c.pid !== null && io.alive(c.pid)).map((c) => c.id),
    machineId: machine.ok ? machine.value.machineId : null,
    hives,
    usage: machine.ok ? Object.fromEntries(machine.value.accounts.map((a) => [a.login, readUsage(io, p, a.login)])) : {},
  };
}
