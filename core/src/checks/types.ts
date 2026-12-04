// The health contract (spec section 8). A check is a pure function over the tick's facts. UNKNOWN means a fact it
// needs could not be read; it counts as FAIL everywhere (spec section 1.1).
import type { BootEntry, BootTarget } from "../boot.js";
import type { ConfigSync } from "../config/load.js";
import type { HiveConfig, MachineConfig } from "../shared/config.js";
import type { CheckoutState } from "../io/git.js";
import type { Result } from "../result.js";
import type { ChildRecord } from "../supervise.js";
import type { Live } from "../resolve.js";
import type { ProjectSnapshot } from "../tracker.js";
import type { SessionState } from "../session.js";
import type { UsageRead } from "../pace.js";

export type Status = "PASS" | "FAIL" | "UNKNOWN";

export interface CheckResult {
  id: string;
  /** "machine", "hive:<id>", "account:<login>", "project:<hive>:<repo>" */
  scope: string;
  status: Status;
  detail: string;
}

export const failing = (r: CheckResult) => r.status !== "PASS";

export interface ProjectFacts {
  repo: string;
  checkout: Result<CheckoutState>;
  labels: Result<string[]>;
  /** per serving account: can it push */
  push: Record<string, Result<boolean>>;
  /** open issues and PRs from the hive's tracker snapshot */
  tracker: Result<ProjectSnapshot>;
}

export interface HiveFacts {
  id: string;
  accounts: string[];
  sync: ConfigSync | null;
  config: Result<HiveConfig>;
  /** per serving account: can it read the config repo (= is a member) */
  member: Record<string, Result<boolean>>;
  /** does the pinned release exist as a tag; null when the config could not be read */
  releaseTag: Result<boolean> | null;
  projects: ProjectFacts[];
  /** the hub's last word on this hive (current TM); null until the hub protocol (#326) delivers one */
  live: Live | null;
  /** per serving account: its session runner's last state */
  sessions: Record<string, SessionState>;
}

export interface Facts {
  now: number;
  machine: Result<MachineConfig>;
  /** the release this daemon runs, e.g. "v2.0.0", or "dev@<sha>" when run from a working checkout */
  release: string;
  bootTarget: BootTarget;
  boot: Result<BootEntry[]>;
  /** pids of running `cli.js daemon` processes */
  daemons: Result<number[]>;
  /** the pid in daemon.pid, if any */
  daemonPid: number | null;
  remnants: Result<string[]>;
  /** gh logins this machine is signed in to */
  ghLogins: Result<string[]>;
  children: ChildRecord[];
  /** ids of recorded children whose process is alive right now */
  aliveChildren: string[];
  machineId: string | null;
  hives: HiveFacts[];
  /** per account on this machine: its usage snapshot (check A03) */
  usage: Record<string, UsageRead>;
}
