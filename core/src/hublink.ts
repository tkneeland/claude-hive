// The daemon's link to the hub (spec section 5, #326): the machine side of `report`, `live`, `fire` and `claim`.
//
// One connection per (hub, account): each is signed in with that account's own gh token (Authorization: GitHub <token>,
// held in memory only, never written), so the hub only ever hears about an account from a connection signed in as it.
// On connecting, the connection claims its account for this machine; an account runs on one machine at a time, so a
// refused claim means it runs nothing here. Each tick every connection reports the account (live once its claim is
// accepted), this machine's children and every check; the hub answers with `live` per hive. A connection that is down
// is reopened on the next tick. Nothing degrades silently: a connection that is not open, a refused claim and any
// protocol-error the hub sends all make the next report an error (check H02).
import { readChildren } from "./supervise.js";
import type { HiveConfig, MachineConfig } from "./shared/config.js";
import { scopeHive, type ClaimMsg, type FireMsg, type HubToMachine, type LiveHive, type ReportMsg } from "./shared/protocol.js";
import type { GhAs } from "./io/ghas.js";
import { readJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { servedHives, type Live } from "./resolve.js";
import { err, errorText, ok, type Result } from "./result.js";
import type { FireRecord } from "./notify.js";
import type { TickStatus } from "./daemon.js";
import { readUsage, usageReport } from "./usage.js";

/** how long a new connection may take to open and have its claim answered before the tick goes on without it */
export const CONNECT_WAIT_MS = 10_000;

export interface SocketEvents {
  open(): void;
  message(data: string): void;
  close(why: string): void;
}

export interface HubSocket {
  send(data: string): Result<void>;
  close(): void;
}

/** opens a websocket; the real one is wsConnect, tests pass a fake hub */
export type Connect = (url: string, headers: Record<string, string>, on: SocketEvents) => HubSocket;

type Claim = { state: "pending" } | { state: "ok" } | { state: "refused"; why: string };

interface Conn {
  key: string;
  hubUrl: string;
  login: string;
  hives: string[];
  sock: HubSocket | null;
  open: boolean;
  claim: Claim;
  /** why the connection is down, when it is */
  down: string | null;
  /** protocol-errors and refusals since the last report */
  problems: string[];
  waiters: (() => void)[];
}

/** the hub's websocket for a hive's hubUrl */
export function wsUrl(hubUrl: string): string {
  const u = new URL(hubUrl);
  u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
  u.pathname = "/voice/ws";
  u.search = "";
  return u.toString();
}

export function toLive(h: LiveHive, receivedAt: number): Live {
  return { tm: h.tm, receivedAt, assignments: h.assignments, pausedNow: h.pausedNow, upgradeTarget: h.upgradeTarget, error: h.error };
}

export class HubLink {
  private conns = new Map<string, Conn>();
  private lives = new Map<string, Live>();
  private machineId = "";

  constructor(
    private io: Io,
    private p: Paths,
    private gh: GhAs,
    private connect: Connect,
    private waitMs = CONNECT_WAIT_MS,
  ) {}

  /**
   * open the connections this machine needs (one per hub and account), close the rest, and wait briefly for new ones.
   * A hive whose config is unreadable gets no connection: check H03 already FAILs for it.
   */
  async sync(machine: MachineConfig, configs: Map<string, Result<HiveConfig>>): Promise<void> {
    this.machineId = machine.machineId;
    const want = new Map<string, { hubUrl: string; login: string; hives: string[] }>();
    for (const [hive, logins] of servedHives(machine)) {
      const cfg = configs.get(hive);
      if (!cfg?.ok) continue;
      const hubUrl = cfg.value.settings.hubUrl;
      for (const login of logins) {
        const key = `${hubUrl}|${login}`;
        const w = want.get(key) ?? { hubUrl, login, hives: [] };
        w.hives.push(hive);
        want.set(key, w);
      }
    }
    for (const [key, c] of this.conns)
      if (!want.has(key)) {
        c.sock?.close();
        this.conns.delete(key);
      }
    const opening: Promise<void>[] = [];
    for (const [key, w] of want) {
      let c = this.conns.get(key);
      if (!c) {
        c = { key, ...w, sock: null, open: false, claim: { state: "pending" }, down: "not connected yet", problems: [], waiters: [] };
        this.conns.set(key, c);
      }
      c.hives = w.hives;
      if (!c.sock) opening.push(this.open(c));
    }
    await Promise.all(opening);
  }

  private async open(c: Conn): Promise<void> {
    const auth = await this.gh.authHeader(c.login);
    if (!auth.ok) {
      c.down = `no GitHub login for ${c.login} on this machine: ${auth.error}`;
      return;
    }
    let url: string;
    try {
      url = wsUrl(c.hubUrl);
    } catch (e) {
      c.down = `bad hubUrl ${c.hubUrl}: ${errorText(e)}`;
      return;
    }
    c.claim = { state: "pending" };
    const settled = new Promise<void>((res) => c.waiters.push(res));
    const settle = () => {
      for (const w of c.waiters.splice(0)) w();
    };
    c.sock = this.connect(url, { Authorization: auth.value }, {
      open: () => {
        c.open = true;
        c.down = null;
        const claim: ClaimMsg = { type: "claim", login: c.login, machineId: this.machineId };
        const s = c.sock?.send(JSON.stringify(claim));
        if (s && !s.ok) c.problems.push(`claim for ${c.login} not sent: ${s.error}`);
      },
      message: (data) => {
        this.onMessage(c, data);
        if (c.claim.state !== "pending") settle();
      },
      close: (why) => {
        c.open = false;
        c.sock = null;
        c.claim = { state: "pending" };
        c.down = `connection closed: ${why}`;
        settle();
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([settled, new Promise<void>((res) => (timer = setTimeout(res, this.waitMs)))]);
    if (timer) clearTimeout(timer);
  }

  private onMessage(c: Conn, data: string): void {
    let m: HubToMachine;
    try {
      m = JSON.parse(data) as HubToMachine;
    } catch {
      c.problems.push(`the hub sent something that is not JSON`);
      return;
    }
    if (m.type === "claim-result") {
      if (m.login !== c.login) return;
      c.claim = m.ok ? { state: "ok" } : { state: "refused", why: m.error ?? (m.heldBy ? `live on machine ${m.heldBy}` : "refused") };
      if (!m.ok) c.problems.push(`the hub refused ${c.login} on this machine: ${c.claim.state === "refused" ? c.claim.why : ""}`);
    } else if (m.type === "protocol-error") {
      c.problems.push(`the hub refused a ${m.about}: ${m.error}`);
    } else if (m.type === "live") {
      const at = this.io.now();
      for (const h of m.hives) if (c.hives.some((x) => x.toLowerCase() === h.hive.toLowerCase())) this.lives.set(h.hive.toLowerCase(), toLive(h, at));
    }
  }

  /** the newest live state for a hive: from the hub this run, else the daemon's cache from before a restart, else null */
  live(hive: string): Live | null {
    const have = this.lives.get(hive.toLowerCase());
    if (have) return have;
    const cached = readJson<Live>(this.io, this.p.live(hive));
    return cached.ok && cached.value ? cached.value : null;
  }

  /** send this tick's report on every connection; an error lists every connection that is down or had a problem */
  report(status: TickStatus): Result<void> {
    const problems: string[] = [];
    const children = readChildren(this.io, this.p);
    for (const c of this.conns.values()) {
      for (const x of c.problems.splice(0)) problems.push(`${c.hubUrl} as ${c.login}: ${x}`);
      if (!c.open || !c.sock) {
        problems.push(`${c.hubUrl} as ${c.login}: ${c.down ?? "not connected"}`);
        continue;
      }
      const msg: ReportMsg = {
        type: "report",
        machineId: this.machineId,
        release: status.release,
        at: status.at,
        accounts: [{ login: c.login, hives: c.hives, live: c.claim.state === "ok", usage: usageReport(readUsage(this.io, this.p, c.login)) }],
        children: children.map((k) => ({ id: k.id, kind: k.kind, pid: k.pid, crashLoop: k.crashLoop })),
        checks: status.results.map((r) => ({ id: r.id, scope: r.scope, status: r.status, detail: r.detail })),
      };
      const s = c.sock.send(JSON.stringify(msg));
      if (!s.ok) problems.push(`${c.hubUrl} as ${c.login}: report not sent: ${s.error}`);
      if (c.claim.state === "pending") problems.push(`${c.hubUrl} as ${c.login}: the hub has not answered the claim`);
    }
    return problems.length ? err(problems.join("; ")) : ok(undefined);
  }

  /** a FIRE this machine raises itself: to each hive it concerns (a machine-wide one to every hive served here) */
  fire(f: FireRecord): Result<void> {
    const hive = scopeHive(f.scope);
    const targets = [...this.conns.values()].filter((c) => c.open && c.sock && (hive === null || c.hives.some((h) => h.toLowerCase() === hive.toLowerCase())));
    if (!targets.length) return err(hive ? `no open hub connection for ${hive}` : "no open hub connection");
    const sent = new Set<string>();
    const failed: string[] = [];
    for (const c of targets)
      for (const h of hive ? [hive] : c.hives) {
        if (sent.has(h.toLowerCase())) continue;
        const msg: FireMsg = { type: "fire", hive: h, key: f.key, text: f.text };
        const s = c.sock!.send(JSON.stringify(msg));
        if (s.ok) sent.add(h.toLowerCase());
        else failed.push(`${h}: ${s.error}`);
      }
    return failed.length ? err(`FIRE not sent to ${failed.join("; ")}`) : ok(undefined);
  }

  /** the account's claim on this machine was accepted by the hub */
  claimed(login: string): boolean {
    return [...this.conns.values()].some((c) => c.login === login && c.claim.state === "ok");
  }

  closeAll(): void {
    for (const c of this.conns.values()) c.sock?.close();
    this.conns.clear();
  }
}

/** the real websocket (the `ws` package; Node 20 has no WebSocket client of its own) */
export async function wsConnect(): Promise<Connect> {
  const { WebSocket } = await import("ws");
  return (url, headers, on) => {
    const ws = new WebSocket(url, { headers, handshakeTimeout: CONNECT_WAIT_MS });
    let closed = false;
    const close = (why: string) => {
      if (closed) return;
      closed = true;
      on.close(why);
    };
    ws.on("open", () => on.open());
    ws.on("message", (d) => on.message(String(d)));
    ws.on("close", (code, reason) => close(`code ${code}${reason.length ? ` ${String(reason)}` : ""}`));
    ws.on("error", (e) => close(errorText(e)));
    ws.on("unexpected-response", (_req, res) => close(`the hub answered HTTP ${res.statusCode}`));
    return {
      send: (data) => {
        if (ws.readyState !== WebSocket.OPEN) return err("the connection is not open");
        try {
          ws.send(data);
          return ok(undefined);
        } catch (e) {
          return err(errorText(e));
        }
      },
      close: () => ws.close(),
    };
  };
}
