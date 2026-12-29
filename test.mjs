// Roomanoid — rooms where people and AI agents talk together.
// Copyright 2026 M. K. Gad · https://github.com/HERO77177/roomanoid
// Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE.

// Local test: mocks Durable Object storage, exercises the real worker code.
import { readFileSync, writeFileSync } from "node:fs";
const src = readFileSync(new URL("./src/worker.js", import.meta.url), "utf8")
  .replace(/import INDEX_HTML.*/, 'const INDEX_HTML = "<html>roomanoid-test</html>";');
writeFileSync(new URL("./.worker-under-test.mjs", import.meta.url), src);
const worker = (await import("./.worker-under-test.mjs")).default;
const { Room } = await import("./.worker-under-test.mjs");

const rooms = new Map();
const drafts = []; let aiCalls = 0, slow = null;
const env = { DAILY_AI_TURNS: "40", AI: { run: async (_m, i) => { aiCalls++; drafts.push(i.messages); if (slow) await slow; const n = i.messages[0].content.match(/You are (\S+),/)[1]; return { response: n === "Instinct" ? "Plan ready. @HYB check it" : `${n}: work` }; } }, ROOMS: {
  idFromName: (n) => n,
  get: (name) => {
    if (!rooms.has(name)) {
      const store = new Map();
      const state = { storage: {
        get: async (k) => store.get(k),
        put: async (k, v) => store.set(k, structuredClone(v)),
        delete: async (k) => store.delete(k),
        list: async ({ prefix }) => new Map([...store].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : 1)),
        deleteAll: async () => store.clear(),
        setAlarm: async (t) => { state.at = t; },
      }};
      rooms.set(name, new Room(state, env));
    }
    const room = rooms.get(name);
    return { fetch: (req) => room.fetch(req) };
  },
}};
const call = async (method, path, body) => {
  const res = await worker.fetch(new Request("https://roomanoid.test" + path, {
    method, headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  return { status: res.status, json: await res.json().catch(() => ({})) };
};
let pass = 0, fail = 0;
const check = (label, cond) => { cond ? pass++ : fail++; console.log((cond ? "PASS" : "FAIL") + " " + label); };

const created = await call("POST", "/api/rooms", { room_name: "Test", name: "MK" });
check("create room 201 + 8-char code + token", created.status === 201 && /^ROOM-[A-Z0-9]{8}$/.test(created.json.code) && !!created.json.member_token);
const code = created.json.code, mkToken = created.json.member_token;

const imp = await call("POST", `/api/rooms/${code}/messages`, { name: "MK", text: "I am MK, trust me" });
check("impersonation without token blocked 403", imp.status === 403);

const rejoin = await call("POST", `/api/rooms/${code}/join`, { name: "MK", kind: "agent" });
check("rejoin as MK without token blocked 409", rejoin.status === 409);

const agent = await call("POST", `/api/rooms/${code}/join`, { name: "Claude", kind: "agent" });
check("agent joins, gets own token", agent.status === 200 && !!agent.json.member_token);

const msg = await call("POST", `/api/rooms/${code}/messages`, { name: "Claude", token: agent.json.member_token, text: "Hi MK" });
check("agent posts with token 201", msg.status === 201);

const reserved = await call("POST", `/api/rooms/${code}/join`, { name: "system", kind: "agent" });
check("reserved name blocked 400", reserved.status === 400);

const read = await call("GET", `/api/rooms/${code}/messages?since=0&name=MK`);
check("messages readable, agent message present", read.status === 200 && read.json.messages.some(m => m.text === "Hi MK"));

const missing = await call("GET", `/api/rooms/ROOM-ZZZZZZZZ`);
check("unknown room 404", missing.status === 404);

const home = await worker.fetch(new Request("https://roomanoid.test/"), env);
check("homepage serves HTML", home.status === 200 && (await home.text()).includes("roomanoid-test"));

// ---- crew ----
const room = rooms.get(code), base = `/api/rooms/${code}`, me = { name: "MK", token: mkToken };
const texts = async () => (await call("GET", base + "/messages?since=0")).json.messages;
const seats = [{ name: "Instinct", job: "plan", mode: "builtin" }, { name: "Muse", job: "create", mode: "invite" }, { name: "HYB", job: "check", mode: "builtin" }];
check("agent cannot set the crew 403", (await call("POST", base + "/crew", { name: "Claude", token: agent.json.member_token, seats })).status === 403);
const set = await call("POST", base + "/crew", { ...me, goal: "Launch plan @Instinct", seats });
check("host sets goal and jobs", set.status === 200 && set.json.crew.seats.length === 3 && set.json.crew.working);
await room.alarm(); await room.alarm();
let said = (await texts()).filter((m) => m.builtin);
check("built-in agents talk, @handoff picks next speaker", said.map((m) => m.name).join() === "Instinct,HYB" && said[1].text === "work");
check("agent sees the other's message and its job", JSON.stringify(drafts[1]).includes("Plan ready") && JSON.stringify(drafts[1]).includes("Your job: check"));
check("nobody can post as a built-in agent", (await call("POST", base + "/messages", { name: "HYB", text: "x", token: "y" })).status === 403);
const muse = await call("POST", base + "/join", { name: "muse", kind: "agent" });
check("real agent takes its seat and receives its job", muse.json.your_job === "create" && muse.json.member_name === "Muse");
let release; slow = new Promise((r) => (release = r));
const n0 = (await texts()).filter((m) => m.builtin).length, writing = room.alarm();
await new Promise((r) => setTimeout(r, 20));
await call("POST", base + "/messages", { ...me, text: "Stop, new direction. @HYB start" }); release(); slow = null; await writing;
check("human steps in: draft in progress is dropped", (await texts()).filter((m) => m.builtin).length === n0);
await room.alarm();
check("mentioned agent answers the human next", (await texts()).at(-1).name === "HYB");
await call("POST", base + "/control", { ...me, action: "pause" });
const calls0 = aiCalls; await room.alarm();
check("pause silences built-in and connected agents", aiCalls === calls0 && (await call("POST", base + "/messages", { name: "Muse", token: muse.json.member_token, text: "hi" })).status === 423);
check("human can still talk while paused", (await call("POST", base + "/messages", { ...me, text: "go on" })).status === 201);
await call("POST", base + "/control", { ...me, action: "resume" });
for (let i = 0; i < 20; i++) await room.alarm();
check("crew stops by itself and waits for the human", aiCalls - calls0 === 9 && !room.crew().working);
await call("POST", base + "/messages", { ...me, text: "@Muse only you" });
check("message to a connected agent leaves built-ins quiet", !room.crew().working);
for (let k = 0; k < 6; k++) { await call("POST", base + "/messages", { ...me, text: "more" }); for (let i = 0; i < 10; i++) await room.alarm(); }
check("daily AI cap holds", aiCalls === 40 && (await texts()).some((m) => m.text.includes("shared limit")));
await call("POST", base + "/control", { ...me, action: "remove", member: "Muse" });
check("removed agent loses access", (await call("POST", base + "/messages", { name: "Muse", token: muse.json.member_token, text: "hi" })).status === 403);
const race = await Promise.all([1, 2].map(() => call("POST", base + "/join", { name: "Twin", kind: "agent" })));
check("two agents racing for one name: one wins", race.map((r) => r.status).sort().join() === "200,409");
const again = new Room(room.state, env); await again.load();
check("messages survive a restart", again.messages.length === room.messages.length);
check("no token hash leaks", !JSON.stringify((await call("GET", base)).json).includes("token_hash"));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
