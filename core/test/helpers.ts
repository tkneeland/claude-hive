import { join } from "node:path";
import { fakeIo, out, type FakeIo } from "../src/io/fake.js";
import { paths } from "../src/paths.js";
import { USAGE_URL } from "../src/usage.js";

export const HOME = "/home/me";
export const P = paths(HOME);
export const HIVE = "acme/acme-hive";
export const PROJ = "acme/game";

export function machineJson(hives = [HIVE]) {
  return JSON.stringify({ version: 1, machineId: "m-1", accounts: [{ login: "alice", claudeConfigDir: "~/.claude", hives }] });
}

export function hiveFiles(over: Record<string, string> = {}): Record<string, string> {
  const dir = P.config(HIVE);
  return {
    [join(dir, ".git", "HEAD")]: "ref: refs/heads/main",
    [join(dir, "hive.json")]: JSON.stringify({ name: "Acme", hubUrl: "https://hub.example", release: "v2.0.0", autoUpgrade: false }),
    [join(dir, "projects.json")]: JSON.stringify([{ repo: PROJ }]),
    [join(dir, "accounts", "alice.json")]: JSON.stringify({ succession: 1 }),
    ...over,
  };
}

/** a machine with no old system and a healthy git/gh world; tests override single answers with longer prefixes */
export function world(files: Record<string, string> = {}): FakeIo {
  const io = fakeIo({ home: HOME, files: { [P.machineFile]: machineJson(), ...files } });
  io.on("screen -ls", out("No Sockets found", 1))
    .on("crontab -l", out("", 1, "crontab: no crontab for me"))
    .on("launchctl list", out("PID\tStatus\tLabel\n-\t0\tdev.claude-hive.daemon\n"))
    .on("gh auth status", out("github.com\n  ✓ Logged in to github.com account alice (keyring)\n"))
    .on("gh auth token --user alice", out("tok-alice\n"))
    .on("gh api repos/acme/acme-hive", out("{}"))
    .on("gh api repos/tkneeland/claude-hive/git/ref/tags/", out("{}"))
    .on(`gh api repos/${PROJ} --jq .permissions.push`, out("true\n"))
    .on(`gh api repos/${PROJ}/labels`, out("review-passed\nreview-blocked\nconflict-risk\nbug\n"))
    .on("gh api graphql", out(JSON.stringify(graphqlRepo())))
    .on("git -C", (args) => {
      const cmd = args.slice(2).join(" ");
      if (cmd.startsWith("symbolic-ref")) return out("origin/main\n");
      if (cmd.startsWith("branch --show-current")) return out("main\n");
      if (cmd.startsWith("status")) return out("");
      if (cmd.startsWith("rev-parse")) return out("abc1234def\n");
      return out("");
    })
    // a signed-in Claude Code login, the usage endpoint and a calm machine (usage and pace, #333)
    .on("security find-generic-password", out(claudeCreds()))
    .on(`HTTP GET ${USAGE_URL}`, out(usageBody()))
    .on("sysctl -n vm.loadavg", out("{ 1.10 1.20 1.30 }\n8\n60\n"))
    .on("pmset -g therm", out("Note: No thermal warning level has been recorded\n"))
    .on("gh repo clone", (args) => {
      io.mkdirp(join(args[3]!, ".git"));
      return out("");
    });
  return io;
}

export interface FakePr {
  number: number;
  createdAt?: string;
  labels?: string[];
  isDraft?: boolean;
  author?: string;
  checks?: { name: string; status: string; conclusion: string | null }[];
}

/** a GitHub GraphQL answer for one repository page */
export function graphqlRepo(o: { mainState?: string | null; prs?: FakePr[]; issues?: { number: number; labels?: string[] }[]; morePrs?: boolean } = {}) {
  return {
    data: {
      repository: {
        defaultBranchRef: { name: "main", target: { oid: "abc1234def", statusCheckRollup: o.mainState === null ? null : { state: o.mainState ?? "SUCCESS" } } },
        pullRequests: {
          pageInfo: { hasNextPage: !!o.morePrs, endCursor: o.morePrs ? "c1" : null },
          nodes: (o.prs ?? []).map((p) => ({
            number: p.number,
            title: `PR ${p.number}`,
            isDraft: !!p.isDraft,
            createdAt: p.createdAt ?? "2026-12-04T11:00:00Z",
            updatedAt: p.createdAt ?? "2026-12-04T11:00:00Z",
            headRefName: `b${p.number}`,
            baseRefName: "main",
            mergeable: "MERGEABLE",
            reviewDecision: null,
            author: { login: p.author ?? "alice" },
            labels: { nodes: (p.labels ?? []).map((name) => ({ name })) },
            commits: {
              nodes: [
                {
                  commit: {
                    oid: `sha${p.number}`,
                    statusCheckRollup: {
                      state: "SUCCESS",
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: (p.checks ?? []).map((c) => ({ __typename: "CheckRun", ...c })),
                      },
                    },
                  },
                },
              ],
            },
          })),
        },
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: (o.issues ?? []).map((i) => ({
            number: i.number,
            title: `I ${i.number}`,
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-01T00:00:00Z",
            labels: { nodes: (i.labels ?? []).map((name) => ({ name })) },
            assignees: { nodes: [] },
          })),
        },
      },
    },
  };
}

/** Claude Code's stored login, as the keychain or .credentials.json holds it */
export function claudeCreds(o: { token?: string; expiresAt?: number } = {}) {
  return JSON.stringify({ claudeAiOauth: { accessToken: o.token ?? "sk-ant-oat-SECRET", refreshToken: "sk-ant-ort-REFRESH", expiresAt: o.expiresAt ?? Date.UTC(2026, 11, 5) } });
}

/** the usage endpoint's answer: utilization and resets_at as the endpoint writes them (ISO with fractions and an offset) */
export function usageBody(o: { five?: number | null; week?: number | null; r5?: string | null; r7?: string | null } = {}) {
  return JSON.stringify({
    five_hour: { utilization: o.five === undefined ? 42.7 : o.five, resets_at: o.r5 === undefined ? "2026-12-04T14:00:00.123456+00:00" : o.r5 },
    seven_day: { utilization: o.week === undefined ? 30 : o.week, resets_at: o.r7 === undefined ? "2026-12-08T09:00:00.5+00:00" : o.r7 },
    seven_day_opus: null,
  });
}
