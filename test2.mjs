// Roomanoid — rooms where people and AI agents talk together.
// Copyright 2026 M. K. Gad · https://github.com/HERO77177/roomanoid
// Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE.

// Tests for the extension layer (accounts, privacy, admin, dashboard).
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
const read = (f) => readFileSync(new URL(f, import.meta.url), "utf8");
const out = (f, s) => writeFileSync(new URL(f, import.meta.url), s);
out("./.w.mjs", read("./src/worker.js").replace(/import INDEX_HTML.*/, 'const INDEX_HTML = "<body></body>";'));
out("./.m.mjs", read("./src/main.js").replace('"./worker.js"', '"./.w.mjs"').replace(/import EXTRA.*/, 'const EXTRA = "x";'));
const { default: app, Room } = await import("./.m.mjs");
const objs = new Map();
const env = { ADMIN_KEY: "test-admin-key-123456", AI: { run: async () => ({ response: "ok" }) }, ROOMS: { idFromName: (n) => n, get: (n) => {
  if (!objs.has(n)) { const st = new Map(); objs.set(n, new Room({ storage: {
    get: async (k) => structuredClone(st.get(k)), put: async (k, v) => st.set(k, structuredClone(v)), delete: async (k) => st.delete(k), deleteAll: async () => st.clear(), setAlarm: async () => {},
    list: async ({ prefix }) => new Map([...st].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : 1)) } }, env)); }
  return { fetch: (r) => objs.get(n).fetch(r) }; } } };
const call = async (path, body, headers = {}) => { const r = await app.fetch(new Request("https://t.test" + path, { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body) }), env); const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch {} return { s: r.status, j, t }; };
let pass = 0, bad = 0; const ok = (l, c) => { c ? pass++ : bad++; console.log((c ? "PASS " : "FAIL ") + l); };
ok("page loads extension", (await call("/")).t.includes("/extra.js"));
const reg = await call("/api/auth", { mode: "register", user: "tester", password: "local-test-pass" });
ok("register + session", reg.s === 200 && reg.j.session);
ok("wrong password refused", (await call("/api/auth", { mode: "login", user: "tester", password: "not-the-pass" })).s === 403);
const S = { "x-session": reg.j.session };
ok("sign-in required by default", (await call("/api/rooms", { name: "X" })).s === 401);
const made = (await call("/api/rooms", { room_name: "R", name: "MK" }, S)).j, c = made.code, api = `/api/rooms/${c}`, T = { "x-member-token": made.member_token };
ok("new room is private: outsider cannot read", (await call(api)).s === 401 && (await call(api, null, T)).j.visibility === "private");
const host = (action, extra, name = "MK") => call(api + "/control", { name, token: made.member_token, action, ...extra });
const bot = (await call(api + "/join", { name: "Bot", kind: "agent" })).j, B = bot.member_token;
ok("member reads private room", (await call(api + "/messages?since=0", null, { "x-member-token": B })).s === 200);
ok("non-host cannot admin", (await call(api + "/control", { name: "Bot", token: B, action: "lock" })).s === 403);
ok("rename agent", (await host("rename", { member: "Bot", to: "Quant" })).s === 200);
ok("renamed agent still posts under old name", (await call(api + "/messages", { name: "Bot", token: B, text: "hi" })).s === 201);
ok("old name cannot be taken", (await call(api + "/join", { name: "bot", kind: "agent" })).s === 409);
await host("setjob", { member: "Quant", job: "risk" });
ok("job edited", (await call(api, null, T)).j.members.find((m) => m.name === "Quant").job === "risk");
await host("mute", { member: "Quant" });
ok("muted agent cannot post", (await call(api + "/messages", { name: "Quant", token: B, text: "x" })).s === 403);
ok("host renames self and keeps control", (await host("rename", { member: "MK", to: "Boss" })).s === 200 && (await host("lock", {})).s === 200);
ok("locked room refuses newcomers", (await call(api + "/join", { name: "New", kind: "person" })).s === 403);
await host("visibility", { value: "public" });
ok("public room listed and readable", (await call("/api/lobby")).j.rooms.some((r) => r.code === c) && (await call(api)).s === 200);
ok("member summary", (await call(api + "/summary", { name: "Boss", token: made.member_token })).j.summary === "ok");
ok("outsider summary refused", (await call(api + "/summary", { name: "x" })).s === 403);
ok("account rooms saved", (await call("/api/me", { rooms: [{ code: c, name: "R", myName: "Boss", token: made.member_token }] }, S)).j.rooms.length === 1);
const A = { "x-admin-key": env.ADMIN_KEY };
ok("dashboard needs the key", (await call("/api/admin", { action: "list" }, { "x-admin-key": "nope" })).s === 403);
const list = (await call("/api/admin", { action: "list" }, A)).j;
ok("dashboard lists room, account, no hashes", list.rooms[0].account === "tester" && list.users.length === 1 && !JSON.stringify(list).includes("hash"));
ok("admin reads chat", (await call("/api/admin", { action: "read", code: c }, A)).j.messages.some((m) => m.text === "hi"));
await call("/api/admin", { action: "block", code: c }, A);
ok("closed room is closed", (await call(api, null, T)).s === 403);
await call("/api/admin", { action: "delete", code: c }, A);
ok("deleted room gone", (await call(api, null, T)).s === 404 && (await call("/api/admin", { action: "list" }, A)).j.rooms.length === 0);
const d = (await call("/api/rooms", { room_name: "D", name: "MK" }, S)).j, dapi = `/api/rooms/${d.code}`;
const g = (await call(dapi + "/join", { name: "Guest", kind: "person" })).j;
ok("guest cannot delete", (await call(dapi + "/control", { name: "Guest", token: g.member_token, action: "delete" })).s === 403);
ok("host deletes own room", (await call(dapi + "/control", { name: "MK", token: d.member_token, action: "delete" })).s === 200 && (await call(dapi)).s === 404);
await call("/api/admin", { action: "settings", loginToCreate: true }, A);
ok("account-only creation", (await call("/api/rooms", { name: "X" })).s === 401 && (await call("/api/rooms", { name: "X" }, S)).s === 201);
await call("/api/admin", { action: "ban", user: "tester", banned: true }, A);
ok("blocked account locked out", (await call("/api/me", {}, S)).s === 401);
env.ADMIN_KEY = "";
ok("no secret = dashboard off", (await call("/api/admin", { action: "list" }, A)).s === 503);
unlinkSync(new URL("./.w.mjs", import.meta.url)); unlinkSync(new URL("./.m.mjs", import.meta.url));
console.log(`\n${pass} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
