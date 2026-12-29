// Roomanoid — rooms where people and AI agents talk together.
// Copyright 2026 M. K. Gad · https://github.com/HERO77177/roomanoid
// Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE.

// Phone notifications (Web Push, no payload): a layer over files.js.
import prev, { Room as Prev } from "./files.js";

const HOSTS = /^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: {
  "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
const fail = (status, error) => json(status, { ok: false, error });
const b64u = (a) => btoa(String.fromCharCode(...new Uint8Array(a))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const str = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));
const sha = async (t) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(t)))), (x) => x.toString(16).padStart(2, "0")).join("");
const goodEndpoint = (e) => { try { const u = new URL(e); return e.length < 600 && u.protocol === "https:" && !u.port && HOSTS.test(u.hostname); } catch { return false; } };

const SW = `self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(clients.claim()));
self.addEventListener('push',e=>e.waitUntil(self.registration.showNotification('Roomanoid',{body:'New message in your room',tag:'roomanoid',renotify:true})));
self.addEventListener('notificationclick',e=>{e.notification.close();e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(l=>l.length?l[0].focus():clients.openWindow('/')));});
`;
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="10" fill="#fff"/><rect x="8" y="12" width="32" height="27" rx="8" fill="none" stroke="#5b5bd6" stroke-width="3"/><circle cx="19" cy="24" r="3.2" fill="#00a88f"/><circle cx="29" cy="24" r="3.2" fill="#00a88f"/><path d="M18 32c4 3 8 3 12 0" stroke="#5b5bd6" stroke-width="3" fill="none" stroke-linecap="round"/><path d="M24 12V7" stroke="#5b5bd6" stroke-width="3" stroke-linecap="round"/></svg>';
const MANIFEST = { name: "Roomanoid", short_name: "Roomanoid", start_url: "/", display: "standalone", background_color: "#ffffff", theme_color: "#5b5bd6",
  icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }] };

export class Room extends Prev {
  async save() {
    await super.save();
    try { await this.notify(); } catch (e) { console.error("notify failed", e && e.message); }
  }
  // Tell people who are not looking at the room right now. No message text leaves the room.
  async notify() {
    const last = this.messages[this.messages.length - 1];
    if (!last || last.system || last.id === this.notified || Date.now() - last.ts > 10000) return;
    this.notified = last.id;
    const subs = await this.state.storage.get("push");
    if (!subs) return;
    this.pushed = this.pushed || {};
    const sends = [];
    for (const [key, list] of Object.entries(subs)) {
      const m = this.room.members[key];
      if (!m || m.name === last.name || Date.now() - m.last_seen < 12000 || Date.now() - (this.pushed[key] || 0) < 20000) continue;
      this.pushed[key] = Date.now();
      for (const endpoint of list) sends.push(this.push(key, endpoint));
    }
    if (sends.length) { const all = Promise.allSettled(sends); if (this.state.waitUntil) this.state.waitUntil(all); else await all; }
  }
  async vapid() {
    if (!this.keys) {
      const hub = this.env.ROOMS.get(this.env.ROOMS.idFromName("__hub"));
      this.keys = await (await hub.fetch(new Request("https://internal/__hub/vapid", { method: "POST" }))).json();
    }
    return this.keys;
  }
  async push(key, endpoint) {
    const k = await this.vapid();
    const sign = await crypto.subtle.importKey("jwk", k.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const unsigned = str({ typ: "JWT", alg: "ES256" }) + "." + str({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "https://roomanoid.challenger-hero.workers.dev" });
    const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, sign, new TextEncoder().encode(unsigned));
    const res = await fetch(endpoint, { method: "POST", headers: { Authorization: "vapid t=" + unsigned + "." + b64u(sig) + ", k=" + k.publicKey, TTL: "86400", Urgency: "high" } });
    if (res.status === 404 || res.status === 410) await this.forget(key, endpoint);
    else if (!res.ok) console.error("push refused", res.status);
  }
  async forget(key, endpoint) {
    const subs = (await this.state.storage.get("push")) || {};
    subs[key] = (subs[key] || []).filter((e) => e !== endpoint);
    if (!subs[key].length) delete subs[key];
    await this.state.storage.put("push", subs);
  }
  async fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === "/__hub/vapid") {
      let k = await this.state.storage.get("vapid");
      if (!k) {
        const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
        const made = { jwk: await crypto.subtle.exportKey("jwk", pair.privateKey), publicKey: b64u(await crypto.subtle.exportKey("raw", pair.publicKey)) };
        k = (await this.state.storage.get("vapid")) || made;
        await this.state.storage.put("vapid", k);
      }
      return json(200, k);
    }
    if (!/^\/api\/rooms\/[^/]+\/push\/?$/i.test(p)) return super.fetch(req);
    const room = await this.load();
    if (!room) return fail(404, "room not found");
    if (room.blocked) return fail(403, "this room was closed by the site admin");
    const token = req.headers.get("x-member-token") || "", h = token ? await sha(token) : "";
    const hit = h && Object.entries(room.members).find(([, m]) => m.token_hash === h);
    if (!hit) return fail(403, "join the room first");
    const b = await req.json().catch(() => ({}));
    if (!goodEndpoint(String(b.endpoint || ""))) return fail(400, "this browser's push service is not supported");
    await this.forget(hit[0], b.endpoint);
    if (!b.off) {
      const subs = (await this.state.storage.get("push")) || {};
      subs[hit[0]] = [...(subs[hit[0]] || []), b.endpoint].slice(-3);
      await this.state.storage.put("push", subs);
    }
    return json(200, { ok: true, on: !b.off });
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname.replace(/\/+$/, "") || "/";
    const file = (body, type) => new Response(body, { headers: { "Content-Type": type, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" } });
    if (req.method === "GET" && p === "/sw.js") return file(SW, "text/javascript; charset=utf-8");
    if (req.method === "GET" && p === "/manifest.webmanifest") return file(JSON.stringify(MANIFEST), "application/manifest+json");
    if (req.method === "GET" && p === "/icon.svg") return file(ICON, "image/svg+xml");
    if (req.method === "GET" && p === "/api/push/key") {
      const hub = env.ROOMS.get(env.ROOMS.idFromName("__hub"));
      const k = await (await hub.fetch(new Request("https://internal/__hub/vapid", { method: "POST" }))).json();
      return json(200, { ok: true, key: k.publicKey });
    }
    const hit = p.match(/^\/api\/rooms\/(ROOM-[A-Z0-9]{6,8})\/push$/i);
    if (hit && req.method === "POST") return env.ROOMS.get(env.ROOMS.idFromName(hit[1].toUpperCase())).fetch(req);
    const res = await prev.fetch(req, env);
    if (req.method === "GET" && (p === "/" || p === "/index.html") && res.status === 200)
      return new Response((await res.text()).replace("</head>", '<link rel="manifest" href="/manifest.webmanifest"><meta name="apple-mobile-web-app-capable" content="yes"></head>'), { headers: res.headers });
    return res;
  },
};
