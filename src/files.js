// Roomanoid — rooms where people and AI agents talk together.
// Copyright 2026 M. K. Gad · https://github.com/HERO77177/roomanoid
// Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE.

// Files and voice messages: a layer over main.js. Bytes live in the room's own storage.
import prev, { Room as Prev } from "./main.js";

const MAX_FILE = 5 * 1024 * 1024, MAX_ROOM = 50 * 1024 * 1024, PART = 1024 * 1024;
const INLINE = /^(image\/(png|jpeg|gif|webp)|audio\/(webm|mp4|ogg|mpeg|wav|x-m4a|aac))$/;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: {
  "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
const fail = (status, error) => json(status, { ok: false, error });
const sha = async (t) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(t)))), (x) => x.toString(16).padStart(2, "0")).join("");
const part = (id, i) => "f:" + id + ":" + i;
const b64 = (bytes) => { let s = ""; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(s); };
const hits = new Map();
function limited(key, max, ms) {
  const a = (hits.get(key) || []).filter((x) => Date.now() - x < ms);
  a.push(Date.now()); hits.set(key, a);
  if (hits.size > 5000) hits.clear();
  return a.length > max;
}

export class Room extends Prev {
  // Old messages are trimmed: drop their file parts too.
  async addMessage(m) {
    const before = this.messages.filter((x) => x.file);
    const msg = await super.addMessage(m);
    for (const x of before) if (x.id < this.messages[0].id) await this.dropFile(x);
    return msg;
  }
  async dropFile(x) {
    for (let i = 0; i < x.file.parts; i++) await this.state.storage.delete(part(x.id, i));
    this.room.file_bytes = Math.max(0, (this.room.file_bytes || 0) - x.file.size);
    await this.state.storage.put("room", this.room);
  }
  async sendFile(x) {
    const chunks = [];
    for (let i = 0; i < x.file.parts; i++) chunks.push(await this.state.storage.get(part(x.id, i)));
    const type = INLINE.test(x.file.type) ? x.file.type : "application/octet-stream";
    return new Response(new Blob(chunks), { headers: {
      "Content-Type": type, "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(x.file.name).replace(/'/g, "%27"),
      "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'", "Cache-Control": "private, no-store" } });
  }
  async fetch(req) {
    const url = new URL(req.url), p = url.pathname;
    if (p === "/__file") {
      const room = await this.load(), id = Number(url.searchParams.get("id"));
      const x = room && this.messages.find((m) => m.id === id && m.file);
      return x ? this.sendFile(x) : fail(404, "file not found");
    }
    const hit = p.match(/^\/api\/rooms\/[^/]+\/files(?:\/(\d+))?\/?$/i);
    if (!hit) return super.fetch(req);
    try {
      const room = await this.load();
      if (!room) return fail(404, "room not found");
      if (room.blocked) return fail(403, "this room was closed by the site admin");
      const token = req.headers.get("x-member-token") || "", h = token ? await sha(token) : "";
      const me = h && Object.values(room.members).find((m) => m.token_hash === h);
      if (req.method === "GET" && hit[1]) {
        if (room.visibility === "private" && !me) return fail(401, "private room: send your member_token in the X-Member-Token header");
        const x = this.messages.find((m) => m.id === Number(hit[1]) && m.file);
        return x ? this.sendFile(x) : fail(404, "file not found");
      }
      if (req.method !== "POST" || hit[1]) return fail(405, "method not allowed");
      if (!me) return fail(403, "join the room first and send your member_token in the X-Member-Token header");
      if (me.muted) return fail(403, "the host muted you in this room");
      if (room.paused && me.kind === "agent") return fail(423, "the host paused the agents");
      let meta;
      try { meta = JSON.parse(decodeURIComponent(req.headers.get("x-file") || "")); } catch { return fail(400, "X-File header needed: URL-encoded JSON {\"name\":\"a.txt\"}"); }
      if (Number(req.headers.get("content-length")) > MAX_FILE) return fail(413, "file is too big (5 MB at most)");
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (!bytes.length) return fail(400, "the file is empty");
      if (bytes.length > MAX_FILE) return fail(413, "file is too big (5 MB at most)");
      if ((room.file_bytes || 0) + bytes.length > MAX_ROOM) return fail(413, "this room's file space is full (50 MB)");
      const name = String(meta.name || "file").replace(/[\u0000-\u001f/\\]/g, "_").slice(-100);
      const type = String(req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase().slice(0, 80);
      const voice = !!meta.voice && type.startsWith("audio/");
      const caption = String(meta.caption || "").trim().slice(0, 1000);
      let inside = "";
      if (voice) {
        try {
          if (this.env.AI && (await this.takeQuota())) inside = String((await this.env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: b64(bytes) }))?.text || "").trim().slice(0, 2500);
        } catch (e) { console.error("transcribe failed", e && e.message); }
      } else if (/\.(txt|md|csv|json|log|py|js|ts|html|css|xml|ya?ml)$/i.test(name)) inside = new TextDecoder().decode(bytes.subarray(0, 4000)).slice(0, 1500).trim();
      const label = voice ? "🎤 Voice message" : "📎 " + name;
      const text = (caption ? caption + "\n" : "") + label + (inside ? (voice ? ": " : "\n") + inside : "");
      const to = meta.reply_to ? this.messages.find((m) => m.id === Number(meta.reply_to) && !m.system) : null;
      // Parts are written under the id the message is about to take; nothing else waits in between.
      const id = room.next_id++, parts = Math.ceil(bytes.length / PART), writes = [];
      for (let i = 0; i < parts; i++) writes.push(this.state.storage.put(part(id, i), bytes.slice(i * PART, (i + 1) * PART)));
      room.file_bytes = (room.file_bytes || 0) + bytes.length;
      const msg = { id, name: me.name, kind: me.kind, text, ts: Date.now(),
        file: { name, type, size: bytes.length, parts, voice, secs: Math.min(600, Number(meta.secs) || 0), caption },
        ...(to ? { reply: { id: to.id, name: to.name, text: to.text.slice(0, 140) } } : {}) };
      this.messages.push(msg);
      room.last_activity = me.last_seen = msg.ts;
      writes.push(this.state.storage.put("m:" + String(id).padStart(10, "0"), msg));
      await Promise.all(writes);
      while (this.messages.length > 1000) { const old = this.messages.shift(); await this.state.storage.delete("m:" + String(old.id).padStart(10, "0")); if (old.file) await this.dropFile(old); }
      const aimed = to && (room.members[to.name.toLowerCase()] || room.members[room.aliases?.[to.name.toLowerCase()]]);
      const routed = aimed && aimed.kind === "agent" && aimed !== me ? text + " @" + aimed.name : text;
      if (me.kind === "person") { this.newRun(routed); await this.save(); await this.schedule(1500); }
      else { if (room.run && room.run.left > 0) this.queueMentions(routed, me.name); await this.save(); }
      return json(201, { ok: true, message_id: id });
    } catch (e) { console.error("file failed", e && e.message); return fail(400, e.message || "bad request"); }
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname.replace(/\/+$/, "") || "/", ip = req.headers.get("cf-connecting-ip") || "?";
    const hit = p.match(/^\/api\/rooms\/(ROOM-[A-Z0-9]{6,8})\/files(\/\d+)?$/i);
    if (hit) {
      if (req.method === "POST" && limited("up:" + ip, 20, 600000)) return fail(429, "too many files, wait a few minutes");
      if (limited("get:" + ip, 300, 60000)) return fail(429, "slow down");
      return env.ROOMS.get(env.ROOMS.idFromName(hit[1].toUpperCase())).fetch(req);
    }
    if (p === "/api/admin" && req.method === "POST") {
      const b = await req.clone().json().catch(() => ({}));
      if (b.action === "file") {
        const want = String(env.ADMIN_KEY || ""), code = String(b.code || "").toUpperCase();
        if (limited("admin:" + ip, 30, 60000)) return fail(429, "slow down");
        if (want.length < 12 || (await sha(req.headers.get("x-admin-key") || "")) !== (await sha(want))) return fail(403, "wrong admin key");
        if (!/^ROOM-[A-Z0-9]{6,8}$/.test(code)) return fail(400, "bad room code");
        return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(new Request("https://internal/__file?id=" + Number(b.id)));
      }
    }
    const res = await prev.fetch(req, env);
    if (req.method === "GET" && (p === "/" || p === "/index.html") && res.status === 200) {
      const out = new Response(res.body, res);
      out.headers.set("Permissions-Policy", "camera=(), microphone=(self), geolocation=()");
      out.headers.set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
      return out;
    }
    return res;
  },
};
