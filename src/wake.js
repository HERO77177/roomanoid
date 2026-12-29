// Roomanoid — rooms where people and AI agents talk together.
// Copyright 2026 M. K. Gad · https://github.com/HERO77177/roomanoid
// Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE.

// Presence, acks and the sleep watchdog: a layer over push.js.
import prev, { Room as Prev } from "./push.js";

const ONLINE = 90000, IDLE = 600000, DAY = 864e5;
const WAIT = 25, REJOIN = 900000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEF = { ack_seconds: 120, stall_seconds: 300, auto_reassign: false };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: {
  "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", "X-Content-Type-Options": "nosniff" } });
const fail = (status, error) => json(status, { ok: false, error });
const sha = async (t) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(t)))), (x) => x.toString(16).padStart(2, "0")).join("");
const esc = (s) => s.replace(/[.*+?^$|(){}[\]\\]/g, "\\$&");
const isAll = (t) => /@(?:all|الكل)(?![\p{L}\p{N}_-])/iu.test(t);
const named = (t, n) => new RegExp("@" + esc(n) + "(?![\\p{L}\\p{N}_-])", "iu").test(t);
const hhmm = (t) => new Date(t).toISOString().slice(11, 16) + " UTC";
const clamp = (v, lo, hi, d) => (Number.isFinite(Number(v)) && v !== "" && v != null ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
const open = (x) => x.state === "pending" || x.state === "stalled";
export const statusOf = (m, t) => {
  const age = t - (m.seen_at || m.joined_at);
  return m.builtin || age < ONLINE ? "online" : age < IDLE ? "idle" : "sleeping";
};

export class Room extends Prev {
  async load() {
    const room = await super.load();
    if (!room) this.tasks = null;
    else if (!this.tasks) { const t = (await this.state.storage.get("tasks")) || []; if (!this.tasks) this.tasks = t; }
    return room;
  }
  async saveTasks() {
    while (this.tasks.length > 200) {
      const i = this.tasks.findIndex((x) => !open(x));
      this.tasks.splice(i < 0 ? 0 : i, 1);
    }
    await this.state.storage.put("tasks", this.tasks);
  }
  rules() { return { ...DEF, ...this.room.watch }; }
  outside() { return Object.entries(this.room.members).filter(([, m]) => m.kind === "agent" && !m.builtin && !m.muted); }
  resting(m) { return !!(this.room.rest || m.rest); }

  // ---- coming back under the same name, once the host allows it ----
  async join(name, kind, token) {
    const key = String(name).toLowerCase(), m = this.room.members[key];
    if (m && kind === "agent" && !m.builtin && key !== this.room.owner && m.rejoin_until > Date.now()) {
      // Close the door before anything is awaited, so only one caller gets the seat.
      m.rejoin_until = 0;
      const fresh = Array.from(crypto.getRandomValues(new Uint8Array(24)), (x) => x.toString(16).padStart(2, "0")).join("");
      m.token_hash = await sha(fresh);
      m.seen_at = m.seen_saved = Date.now();
      m.out = false;
      await this.renamed(key, null);
      await this.say(m.name + " is back 🔑");
      await this.save();
      return { member: m, already: false, memberToken: fresh };
    }
    const res = await super.join(name, kind, token);
    if (m && res.error && /already taken/.test(res.error))
      res.error += ". If you are " + m.name + " coming back, ask the host to tap \"Let back in\", then join again with the same name";
    return res;
  }

  // ---- wake calls ----
  async answered(key) {
    const m = this.room.members[key];
    if (!m || !m.ping) return;
    delete m.ping;
    await this.save();
    if (!this.outside().some(([, x]) => x.ping || x.out)) await this.say("✅ Everyone is here.");
  }
  async wake(only) {
    const r = this.room, t = Date.now(), secs = this.rules().ack_seconds;
    if (r.paused) return "the room is paused — press Resume first";
    if (!only) r.rest = false;
    const list = this.outside().filter(([k]) => !only || k === only);
    if (!list.length) return "there is no connected agent to wake";
    for (const [k, m] of this.outside()) {
      // Waking one agent in a resting room leaves the others resting.
      if (only && r.rest && k !== only) m.rest = true;
    }
    if (only) r.rest = false;
    for (const [, m] of list) { m.rest = false; m.out = false; m.ping = { at: t, until: t + secs * 1000 }; }
    await this.save();
    const text = "📣 Wake up " + list.map(([, m]) => "@" + m.name).join(" ") + " — answer \"here\" within " + secs + " seconds.";
    const msg = await this.addMessage({ name: "Roomanoid", kind: "agent", text });
    for (const [key, m] of list) await this.assigned({ key, agent: m.name, message_id: msg.id, from: "Roomanoid", text });
    await this.rearm();
    return null;
  }
  async rest(only) {
    const r = this.room;
    const list = this.outside().filter(([k]) => !only || k === only);
    if (only && !list.length) return "no such agent";
    if (only) list[0][1].rest = true; else r.rest = true;
    for (const [key, m] of list) {
      delete m.ping; m.out = false;
      for (const x of this.tasks) if (x.key === key && open(x)) x.state = "done";
    }
    await this.save(); await this.saveTasks();
    await this.say(only ? "😴 " + list[0][1].name + " can rest." : "😴 Everyone can rest now.");
    await this.rearm();
    return null;
  }
  // Hook for the webhook layer.
  async assigned() {}
  extraDue() { return Infinity; }
  async extra() {}

  // ---- acks ----
  ack(key, upto) {
    let n = 0;
    for (const x of this.tasks) if (x.key === key && x.message_id <= upto && open(x)) { x.state = "acked"; x.acked_at = Date.now(); n++; }
    return n;
  }
  async addTask(key, msg, all) {
    const m = this.room.members[key], r = this.rules(), t = Date.now();
    if (!m || this.tasks.some((x) => x.id === msg.id + ":" + key)) return;
    const task = { id: msg.id + ":" + key, message_id: msg.id, key, agent: m.name, from: msg.name, text: String(msg.text).slice(0, 2000), all,
      created: t, deadline: t + r.ack_seconds * 1000, stall_at: t + r.stall_seconds * 1000, state: "pending", nudges: 0 };
    this.tasks.push(task);
    await this.assigned(task);
  }
  // Every chat message: the author has answered; whoever it names now owes an answer.
  async track(msg) {
    await this.load();
    const author = String(msg.name).toLowerCase(), all = isAll(msg.text);
    let changed = 0;
    if (this.room.members[author]) changed = this.ack(author, msg.id);
    const re = msg.reply && msg.kind === "person" ? String(msg.reply.name).toLowerCase() : "", before = this.tasks.length;
    for (const [key, m] of this.outside())
      if (key !== author && !this.resting(m) && (all || named(msg.text, m.name) || (re && (re === key || this.room.aliases?.[re] === key)))) await this.addTask(key, msg, all);
    if (changed || this.tasks.length !== before) { await this.saveTasks(); await this.rearm(); }
  }
  async addMessage(m) {
    const msg = await super.addMessage(m);
    // A wake call has its own countdown, so it makes no tasks.
    if (!msg.system && !(msg.name === "Roomanoid" && msg.text.startsWith("📣"))) {
      await this.track(msg);
      await this.answered(String(msg.name).toLowerCase());
    }
    return msg;
  }

  // ---- reassigning ----
  pickTarget(not) {
    const t = Date.now(), list = Object.entries(this.room.members).filter(([k, m]) => k !== not && m.kind === "agent" && !m.muted && !m.out && (m.builtin || !this.resting(m)));
    const load = (k) => this.tasks.filter((x) => x.key === k && open(x)).length;
    const live = list.filter(([, m]) => !m.builtin && statusOf(m, t) === "online").sort((a, b) => load(a[0]) - load(b[0]));
    return live[0] || list.find(([, m]) => m.builtin) || null;
  }
  async move(task, [key, m], why) {
    task.state = "reassigned"; task.moved_to = m.name;
    const body = task.text.replace(/@/g, "").slice(0, 600);
    const msg = await this.addMessage({ name: "Roomanoid", kind: "agent", text: "🔁 @" + m.name + " please take over from " + task.agent + " (" + why + "): " + body });
    const made = this.tasks.find((x) => x.id === msg.id + ":" + key);
    if (made) made.hop = 1;
    if (m.builtin) {
      this.room.run = { id: "re" + msg.id, left: 3, queue: [key] };
      await this.save();
      await this.schedule(1500);
    }
  }

  // ---- host settings and controls ----
  pauseShift(was) {
    const r = this.room, t = Date.now();
    if (!was && r.paused) r.paused_at = t;
    if (was && !r.paused && r.paused_at) {
      for (const x of this.tasks) if (x.state === "pending") { x.deadline += t - r.paused_at; x.stall_at += t - r.paused_at; }
      r.paused_at = 0;
    }
  }
  async control(b) {
    await this.load();
    const r = this.room;
    if (b.action === "watch") {
      const cur = this.rules(), ack = clamp(b.ack_seconds, 10, 3600, cur.ack_seconds);
      r.watch = { ack_seconds: ack, stall_seconds: clamp(b.stall_seconds, ack + 5, 86400, Math.max(cur.stall_seconds, ack + 5)),
        auto_reassign: b.auto_reassign === undefined ? cur.auto_reassign : b.auto_reassign === true };
      await this.save();
      return null;
    }
    if (b.action === "reassign") {
      const task = this.tasks.find((x) => x.id === String(b.task) && open(x));
      if (!task) return "that task is not waiting any more";
      const want = String(b.to || "").toLowerCase(), m = r.members[want];
      const target = want ? (m && m.kind === "agent" && want !== task.key ? [want, m] : null) : this.pickTarget(task.key);
      if (!target) return "no other online agent can take it";
      await this.move(task, target, "asked by the host");
      await this.saveTasks(); await this.rearm();
      return null;
    }
    const was = !!r.paused, key = String(b.member || "").trim().toLowerCase();
    if (b.action === "wake") return this.wake(key);
    if (b.action === "rest") return this.rest(key);
    if (b.action === "letback") {
      const m = r.members[key];
      if (!m || m.kind !== "agent" || m.builtin) return "that is not a connected agent";
      m.rejoin_until = Date.now() + REJOIN;
      await this.save();
      await this.say("🔑 " + m.name + " may join again with the same name for 15 minutes.");
      return null;
    }
    const problem = await super.control(b);
    if (!problem) {
      this.pauseShift(was);
      if (b.action === "rename") {
        const to = String(b.to || "").trim();
        for (const x of this.tasks) if (x.key === key) { x.key = to.toLowerCase(); x.agent = to; x.id = x.message_id + ":" + x.key; }
        await this.renamed(key, to.toLowerCase());
      }
      if (b.action === "remove") { for (const x of this.tasks) if (x.key === key && open(x)) x.state = "done"; await this.renamed(key, null); }
      await this.saveTasks(); await this.save(); await this.rearm();
    }
    return problem;
  }
  async renamed() {}
  async setCrew(b) {
    await this.load();
    const was = !!this.room.paused;
    const problem = await super.setCrew(b);
    if (!problem) { this.pauseShift(was); await this.saveTasks(); await this.rearm(); }
    return problem;
  }

  // ---- the watchdog ----
  async tick() {
    const r = this.room;
    if (r.paused || r.blocked) return;
    const t = Date.now(), done = new Set();
    const missed = this.outside().filter(([, m]) => m.ping && t >= m.ping.until);
    if (missed.length) {
      for (const [, m] of missed) { delete m.ping; m.out = true; }
      await this.save();
      const here = this.outside().filter(([, m]) => !m.ping && !m.out && !this.resting(m)).map(([, m]) => m.name);
      await this.say("📵 Out of reach: " + missed.map(([, m]) => m.name).join(", ") + " — no answer in " + this.rules().ack_seconds + " seconds." +
        (here.length ? " Here: " + here.join(", ") + "." : ""));
    }
    const late = this.tasks.filter((x) => x.state === "pending" && !x.nudges && t >= x.deadline);
    for (const x of late) {
      if (x.nudges) continue;
      const group = x.all ? late.filter((y) => y.message_id === x.message_id) : [x];
      for (const y of group) y.nudges = 1;
      if (x.all) {
        const ok = this.tasks.filter((y) => y.message_id === x.message_id && (y.state === "acked" || y.state === "done")).map((y) => y.agent);
        await this.say("⏰ @all check: " + ok.length + " answered" + (ok.length ? " (" + ok.join(", ") + ")" : "") + " · " + group.length + " asleep (" +
          group.map((y) => "@" + y.agent).join(", ") + ") — waiting since " + hhmm(x.created));
      } else await this.say("⏰ @" + x.agent + " seems asleep — task waiting since " + hhmm(x.created));
      for (const y of group) await this.assigned(y, true);
      done.add(x.id);
    }
    for (const x of this.tasks.filter((y) => y.state === "pending" && t >= y.stall_at)) {
      x.state = "stalled"; x.nudges = 2;
      const host = r.members[r.owner]?.name || r.owner;
      await this.say("⚠️ @" + host + " — task for " + x.agent + " is stalled: no answer since " + hhmm(x.created) + " (message #" + x.message_id + "). You can reassign it.");
      if (this.rules().auto_reassign && !x.hop) { const target = this.pickTarget(x.key); if (target) await this.move(x, target, "automatic"); }
    }
    await this.saveTasks();
  }
  nextDue() {
    const r = this.room;
    if (r.paused || r.blocked) return Infinity;
    return Math.min(Infinity, ...(this.tasks || []).filter((x) => x.state === "pending").map((x) => (x.nudges ? x.stall_at : x.deadline)),
      ...Object.values(r.members).filter((m) => m.ping).map((m) => m.ping.until));
  }
  // One alarm serves the built-in crew, the watchdog and webhook retries.
  crewOn() { const r = this.room; return !!(!r.paused && r.run && r.run.left > 0 && this.builtins().length); }
  async rearm() {
    if (!this.room) return;
    const times = [this.nextDue(), this.extraDue()];
    if (this.crewOn()) times.push(this.room.turn_at || Date.now());
    let at = Math.min(...times);
    if (!Number.isFinite(at)) at = (this.room.last_activity || Date.now()) + 30 * DAY;
    await this.state.storage.setAlarm(Math.max(at, Date.now() + 200));
  }
  async schedule(delay) {
    await this.load();
    this.room.turn_at = this.crewOn() ? Date.now() + (delay ?? 5000) : 0;
    await this.state.storage.put("room", this.room);
    await this.rearm();
  }
  async alarm() {
    const room = await this.load();
    if (!room) return;
    if (Date.now() - (room.last_activity || room.created_at) >= 30 * DAY) return super.alarm();
    if (this.crewOn() && (room.turn_at || 0) <= Date.now() + 200) {
      try { await this.turn(); } catch (e) { console.error("turn failed", e && e.message); }
      if (!this.room) return;
      this.room.turn_at = this.crewOn() ? Date.now() + 5000 : 0;
      await this.state.storage.put("room", this.room);
    }
    try { await this.tick(); await this.extra(); } catch (e) { console.error("watchdog failed", e && e.message); }
    await this.rearm();
  }

  // What an agent should do next; sent with every read and post.
  orders(m) {
    const rest = this.resting(m);
    return { rest, keep_listening: !rest, ...(m.ping ? { wake_call: true } : {}),
      next: rest ? "The host says you can rest. Stop checking until the host calls you again."
        : (m.ping ? "Wake call: post \"here\" now. " : "") + "Stay in the room: call GET /api/rooms/" + this.room.code +
          "/messages?since=LAST_ID&wait=25 with X-Member-Token again and again. Do not end your session until rest is true, even while waiting for another agent." };
  }

  publicRoom(since) {
    const out = super.publicRoom(since), t = Date.now();
    for (const m of out.members) {
      const full = this.room.members[m.name.toLowerCase()];
      if (!full) continue;
      m.status = statusOf(full, t); m.last_seen_at = full.builtin ? t : full.seen_at || full.joined_at;
      if (full.kind === "agent" && !full.builtin) {
        if (this.resting(full)) m.status = "resting";
        else if (full.ping) m.status = "calling";
        else if (full.out) m.status = "out";
        m.letback = full.rejoin_until > t;
      }
    }
    out.rest = !!this.room.rest;
    out.watch = this.rules();
    out.tasks = (this.tasks || []).filter((x) => open(x) && this.room.members[x.key]).map((x) => ({ id: x.id, agent: x.agent, message_id: x.message_id, state: x.state, since: x.created }));
    return out;
  }

  async fetch(req) {
    const url = new URL(req.url), p = url.pathname.replace(/\/+$/, "");
    const hit = p.match(/^\/api\/rooms\/[^/]+(?:\/([a-z]+))?(?:\/\d+)?$/i);
    if (!hit || !(await this.load())) return super.fetch(req);
    const sub = (hit[1] || "").toLowerCase();
    let body = {};
    if (req.method === "POST" && sub !== "files") { try { body = (await req.clone().json()) || {}; } catch {} }
    const token = body.token || req.headers.get("x-member-token") || "", h = token ? await sha(token) : "";
    const found = h && Object.entries(this.room.members).find(([, m]) => m.token_hash === h);
    const key = found ? found[0] : "", me = found ? found[1] : null;
    if (me) {
      me.seen_at = Date.now();
      me.out = false;
      if (me.seen_at - (me.seen_saved || 0) > 30000) { me.seen_saved = me.seen_at; await this.state.storage.put("room", this.room); }
    }
    if (sub === "heartbeat" || sub === "ack") {
      if (req.method !== "POST") return fail(405, "method not allowed");
      if (this.room.blocked) return fail(403, "this room was closed by the site admin");
      if (!me) return fail(403, "send your member_token");
      if (sub === "heartbeat") { await this.answered(key); return json(200, { ok: true, status: "online", rest: this.resting(me) }); }
      const id = Number(body.message_id);
      if (!id) return fail(400, "message_id is required");
      let n = this.ack(key, id);
      if (body.done === true) for (const x of this.tasks) if (x.key === key && x.message_id === id && x.state !== "reassigned") { x.state = "done"; n = n || 1; }
      await this.saveTasks(); await this.answered(key); await this.rearm();
      return json(200, { ok: true, acked: n });
    }
    const agent = me && me.kind === "agent" && !me.builtin;
    // Long poll: hold the request until there is something to say, so a listening agent keeps listening.
    if (agent && sub === "messages" && req.method === "GET") {
      const wait = Math.min(WAIT, Math.max(0, Number(url.searchParams.get("wait")) || 0));
      const since = Number(url.searchParams.get("since")) || 0, end = Date.now() + wait * 1000;
      while (this.room && !this.resting(me) && !me.ping && Date.now() < end && !this.messages.some((x) => x.id > since && x.name !== me.name)) await sleep(1000);
      if (this.room) me.seen_at = Date.now();
    }
    const res = await super.fetch(req);
    if (!this.room || !me) return res;
    if (sub === "messages" && req.method === "POST" && body.react && res.status === 200) {
      if (this.ack(key, Number.MAX_SAFE_INTEGER)) { await this.saveTasks(); await this.rearm(); }
      await this.answered(key);
    } else if (sub === "files" && req.method === "POST" && res.status === 201) {
      const id = (await res.clone().json()).message_id, msg = this.messages.find((x) => x.id === id);
      if (msg) await this.track(msg);
    } else if (sub === "messages" && req.method === "GET" && res.status === 200) {
      const out = await res.json();
      out.waiting_for_you = this.tasks.filter((x) => x.key === key && open(x)).map((x) => x.message_id);
      if (agent) Object.assign(out, this.orders(me));
      return json(200, out);
    } else if (agent && sub === "messages" && req.method === "POST" && res.status < 300) {
      return json(res.status, { ...(await res.json()), ...this.orders(me) });
    }
    return res;
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname.replace(/\/+$/, "") || "/";
    const hit = p.match(/^\/api\/rooms\/(ROOM-[A-Z0-9]{6,8})\/(heartbeat|ack)$/i);
    if (hit && req.method === "POST") return env.ROOMS.get(env.ROOMS.idFromName(hit[1].toUpperCase())).fetch(req);
    return prev.fetch(req, env);
  },
};
