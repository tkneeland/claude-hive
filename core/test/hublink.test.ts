// The daemon's link to the hub (#326 machine side): connections, claims, reports, live state and FIREs, against a
// fake hub. Every way a report can fail to land must show as an error (check H02), never as silence.
import { describe, expect, it } from "vitest";
import { HubLink, wsUrl, type Connect, type SocketEvents } from "../src/hublink.js";
import { out } from "../src/io/fake.js";
import { GhAs } from "../src/io/ghas.js";
import { writeJson } from "../src/io/types.js";
import type { HiveConfig, MachineConfig } from "../src/shared/config.js";
import type { LiveHive } from "../src/shared/protocol.js";
import type { TickStatus } from "../src/daemon.js";
import { ok, type Result } from "../src/result.js";
import { usageFile } from "../src/usage.js";
import { HIVE, P, world } from "./helpers.js";

const OTHER = "acme/side-hive";

interface FakeSock {
  url: string;
  headers: Record<string, string>;
  on: SocketEvents;
  sent: any[];
  closed: boolean;
}

/** a fake hub: records every socket; `auto` opens it and answers claims at once */
function fakeHub(auto: { claim?: (login: string) => { ok: boolean; heldBy?: string } } | null = { claim: () => ({ ok: true }) }) {
  const socks: FakeSock[] = [];
  const connect: Connect = (url, headers, on) => {
    const s: FakeSock = { url, headers, on, sent: [], closed: false };
    socks.push(s);
    if (auto)
      queueMicrotask(() => {
        on.open();
        const claim = s.sent.find((m) => m.type === "claim");
        if (claim && auto.claim) on.message(JSON.stringify({ type: "claim-result", login: claim.login, machineId: claim.machineId, ...auto.claim(claim.login) }));
      });
    return {
      send: (d) => {
        if (s.closed) return { ok: false, error: "the connection is not open" };
        s.sent.push(JSON.parse(d));
        return ok(undefined);
      },
      close: () => {
        s.closed = true;
      },
    };
  };
  return { socks, connect };
}

const hiveCfg = (id: string, hubUrl = "https://hub.example"): HiveConfig => ({
  id,
  settings: { name: id, hubUrl, release: "v2.0.0", autoUpgrade: false, ntfyTopic: null },
  projects: [],
  accounts: {},
});

const machine = (accounts: MachineConfig["accounts"]): MachineConfig => ({ version: 1, machineId: "m-1", accounts });
const status = (): TickStatus => ({ at: 5, release: "v2.0.0", actions: [], results: [{ id: "M01", scope: "machine", status: "PASS", detail: "" }], undelivered: [] });
const liveHive = (hive: string): LiveHive => ({ hive, tm: { login: "alice", machineId: "m-1", since: 1 }, assignments: [{ login: "alice", machineId: "m-1" }], pausedNow: null, upgradeTarget: "v2.0.0", error: null });

function setup(hub = fakeHub(), accounts: MachineConfig["accounts"] = [{ login: "alice", claudeConfigDir: "~", hives: [HIVE] }]) {
  const io = world();
  io.on("gh auth token --user bob", out("tok-bob\n"));
  const link = new HubLink(io, P, new GhAs(io), hub.connect, 50);
  const configs = new Map<string, Result<HiveConfig>>([
    [HIVE, ok(hiveCfg(HIVE))],
    [OTHER, ok(hiveCfg(OTHER, "https://other-hub.example"))],
  ]);
  return { io, link, hub, configs, m: machine(accounts) };
}

describe("hub link", () => {
  it("one connection per account, signed in with that account's own token, claiming it for this machine", async () => {
    const { link, hub, configs, m } = setup(fakeHub(), [
      { login: "alice", claudeConfigDir: "~", hives: [HIVE] },
      { login: "bob", claudeConfigDir: "~", hives: [HIVE] },
    ]);
    await link.sync(m, configs);
    expect(hub.socks.map((s) => [s.url, s.headers.Authorization])).toEqual([
      ["wss://hub.example/voice/ws", "GitHub tok-alice"],
      ["wss://hub.example/voice/ws", "GitHub tok-bob"],
    ]);
    expect(hub.socks.map((s) => s.sent[0])).toEqual([
      { type: "claim", login: "alice", machineId: "m-1" },
      { type: "claim", login: "bob", machineId: "m-1" },
    ]);
    expect(link.claimed("alice")).toBe(true);
    await link.sync(m, configs);
    expect(hub.socks).toHaveLength(2);
  });

  it("each report names only its own account, live once claimed, with the children and every check", async () => {
    const { io, link, hub, configs, m } = setup();
    writeJson(io, P.children, [{ id: "merger:x", kind: "merger", pid: 7, starts: [], crashLoop: false, lastError: null }]);
    await link.sync(m, configs);
    expect(link.report(status())).toEqual({ ok: true, value: undefined });
    const r = hub.socks[0]!.sent.find((x) => x.type === "report");
    expect(r).toEqual({
      type: "report",
      machineId: "m-1",
      release: "v2.0.0",
      at: 5,
      accounts: [{ login: "alice", hives: [HIVE], live: true, usage: null }],
      children: [{ id: "merger:x", kind: "merger", pid: 7, crashLoop: false }],
      checks: [{ id: "M01", scope: "machine", status: "PASS", detail: "" }],
    });
  });

  it("#333: the report carries the account's usage snapshot once the daemon has read one", async () => {
    const { io, link, hub, configs, m } = setup();
    writeJson(io, usageFile(P, "alice"), { version: 1, login: "alice", attemptedAt: 3, error: null, snapshot: { at: 3, fiveHour: { usedPct: 41, resetsAt: 9 }, weekly: { usedPct: 12, resetsAt: 9 } } });
    await link.sync(m, configs);
    link.report(status());
    const r = hub.socks[0]!.sent.find((x) => x.type === "report") as { accounts: { usage: unknown }[] };
    expect(r.accounts[0]!.usage).toEqual({ at: 3, fiveHour: 41, weekly: 12 });
  });

  it("a refused claim: the account is reported not live and the report is an error naming the other machine", async () => {
    const { link, hub, configs, m } = setup(fakeHub({ claim: () => ({ ok: false, heldBy: "m-2" }) }));
    await link.sync(m, configs);
    const r = link.report(status());
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/refused alice on this machine: live on machine m-2/);
    expect(hub.socks[0]!.sent.find((x) => x.type === "report").accounts[0].live).toBe(false);
    expect(link.claimed("alice")).toBe(false);
  });

  it("a hub that never answers the claim, a closed connection and a missing gh login are all report errors", async () => {
    const silent = setup(fakeHub({}));
    await silent.link.sync(silent.m, silent.configs);
    const r1 = silent.link.report(status());
    expect(!r1.ok && r1.error).toMatch(/has not answered the claim/);

    const { link, hub, configs, m } = setup();
    await link.sync(m, configs);
    hub.socks[0]!.on.close("code 1006");
    const r2 = link.report(status());
    expect(!r2.ok && r2.error).toMatch(/connection closed: code 1006/);
    await link.sync(m, configs);
    expect(hub.socks).toHaveLength(2);
    expect(link.report(status()).ok).toBe(true);

    const nobody = setup(fakeHub(), [{ login: "carol", claudeConfigDir: "~", hives: [HIVE] }]);
    await nobody.link.sync(nobody.m, nobody.configs);
    const r3 = nobody.link.report(status());
    expect(!r3.ok && r3.error).toMatch(/no GitHub login for carol/);
    expect(nobody.hub.socks).toHaveLength(0);
  });

  it("a protocol-error from the hub fails the next report, once", async () => {
    const { link, hub, configs, m } = setup();
    await link.sync(m, configs);
    hub.socks[0]!.on.message(JSON.stringify({ type: "protocol-error", about: "report", error: "acme/acme-hive: no such hive on this hub for alice" }));
    const r = link.report(status());
    expect(!r.ok && r.error).toMatch(/the hub refused a report: acme\/acme-hive: no such hive/);
    expect(link.report(status()).ok).toBe(true);
  });

  it("live state: the hub's frame for the hives this connection serves; the cache from before a restart until then", async () => {
    const { io, link, hub, configs, m } = setup();
    expect(link.live(HIVE)).toBeNull();
    writeJson(io, P.live(HIVE), { tm: null, receivedAt: 1 });
    expect(link.live(HIVE)).toEqual({ tm: null, receivedAt: 1 });
    await link.sync(m, configs);
    hub.socks[0]!.on.message(JSON.stringify({ type: "live", at: 9, hives: [liveHive("Acme/Acme-Hive"), liveHive(OTHER)] }));
    expect(link.live(HIVE)).toMatchObject({ tm: { login: "alice", machineId: "m-1" }, assignments: [{ login: "alice", machineId: "m-1" }], upgradeTarget: "v2.0.0" });
    // OTHER is not served by this connection, so its state is not taken from it
    expect(link.live(OTHER)).toBeNull();
  });

  it("FIREs: a hive's to that hive, a machine-wide one to every hive served, none without a connection", async () => {
    const { link, hub, configs, m } = setup(fakeHub(), [
      { login: "alice", claudeConfigDir: "~", hives: [HIVE] },
      { login: "bob", claudeConfigDir: "~", hives: [OTHER] },
    ]);
    expect(link.fire({ key: "k", scope: "machine", text: "t", since: 0, raisedAt: 0, deliveredVia: null, lastError: null }).ok).toBe(false);
    await link.sync(m, configs);
    expect(link.fire({ key: "D00", scope: "machine", text: "tick crashed", since: 0, raisedAt: 0, deliveredVia: null, lastError: null }).ok).toBe(true);
    expect(link.fire({ key: "A04", scope: `hive:${OTHER}`, text: "crash loop", since: 0, raisedAt: 0, deliveredVia: null, lastError: null }).ok).toBe(true);
    const fires = hub.socks.map((s) => s.sent.filter((x) => x.type === "fire").map((x) => `${x.hive} ${x.key}`));
    expect(fires).toEqual([[`${HIVE} D00`], [`${OTHER} D00`, `${OTHER} A04`]]);
  });

  it("an account that stops serving a hive has its connection closed; a hive with an unreadable config gets none", async () => {
    const { link, hub, configs, m } = setup();
    await link.sync(m, configs);
    await link.sync(machine([]), configs);
    expect(hub.socks[0]!.closed).toBe(true);
    const broken = new Map<string, Result<HiveConfig>>([[HIVE, { ok: false, error: "bad hive.json" }]]);
    await link.sync(m, broken);
    expect(hub.socks).toHaveLength(1);
  });

  it("the websocket URL for a hubUrl", () => {
    expect(wsUrl("https://hive-hub.fly.dev")).toBe("wss://hive-hub.fly.dev/voice/ws");
    expect(wsUrl("http://localhost:8787/x?y=1")).toBe("ws://localhost:8787/voice/ws");
  });
});

describe("the real websocket (ws)", () => {
  it("sends the Authorization header, passes frames both ways, and reports an HTTP refusal and a close", async () => {
    const { WebSocketServer } = await import("ws");
    const http = await import("node:http");
    const { wsConnect } = await import("../src/hublink.js");
    const server = http.createServer((_req, res) => {
      res.writeHead(401);
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true });
    const seen: { auth?: string; frames: string[] } = { frames: [] };
    server.on("upgrade", (req, sock, head) => {
      if (req.headers.authorization !== "GitHub good") {
        sock.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        sock.destroy();
        return;
      }
      seen.auth = req.headers.authorization;
      wss.handleUpgrade(req, sock, head, (ws) => {
        ws.on("message", (d) => {
          seen.frames.push(String(d));
          ws.send(JSON.stringify({ type: "claim-result", login: "alice", machineId: "m-1", ok: true }));
          ws.close(1000, "bye");
        });
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const connect = await wsConnect();
    const url = `ws://127.0.0.1:${port}/voice/ws`;

    const events: string[] = [];
    await new Promise<void>((done) => {
      const s = connect(url, { Authorization: "GitHub good" }, {
        open: () => {
          events.push("open");
          s.send(JSON.stringify({ type: "claim", login: "alice", machineId: "m-1" }));
        },
        message: (d) => events.push(`msg ${JSON.parse(d).type}`),
        close: (why) => {
          events.push(`close ${why}`);
          done();
        },
      });
    });
    expect(seen.auth).toBe("GitHub good");
    expect(seen.frames.map((f) => JSON.parse(f).type)).toEqual(["claim"]);
    expect(events).toEqual(["open", "msg claim-result", "close code 1000 bye"]);

    const refused = await new Promise<string>((done) => {
      connect(url, { Authorization: "GitHub bad" }, { open: () => done("opened"), message: () => {}, close: (why) => done(why) });
    });
    expect(refused).toMatch(/401/);
    wss.close();
    server.close();
  });
});
