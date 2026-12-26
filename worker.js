import { DurableObject } from "cloudflare:workers";
import seite from "./app.html";
import schrift from "./schrift.woff2";
import qrcode from "./qrcode.js";
import FRAGEN from "./fragen.js";

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const pfad = url.pathname.replace(/\/+$/, "") || "/";
    if (pfad === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("WebSocket erwartet", { status: 426 });
      return env.SPIEL.get(env.SPIEL.idFromName("spiel")).fetch(req);
    }
    if (pfad === "/" || pfad === "/host" || pfad === "/vorschau")
      return new Response(seite, { headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-cache" } });
    if (pfad === "/qr.svg") {
      const q = qrcode(0, "M");
      q.addData(url.origin + "/");
      q.make();
      return new Response(q.createSvgTag({ scalable: true, margin: 0 }), { headers: { "content-type": "image/svg+xml" } });
    }
    if (pfad === "/schrift.woff2")
      return new Response(schrift, { headers: { "content-type": "font/woff2", "cache-control": "public, max-age=604800" } });
    return Response.redirect(url.origin + "/", 302);
  },
};

const NEU = () => ({
  phase: "lobby", round: 0, teams: [], used: [], deadline: null, paused: null, notice: "",
  settings: { rounds: 40, write: 90, vote: 30, reveal: 15, options: 5, bluff: false },
});
const ERLAUBT = {
  rounds: [5, 10, 20, 30, 40], write: [0, 60, 90, 120, 180], vote: [0, 20, 30, 45, 60],
  reveal: [0, 10, 15, 25], options: [4, 5], bluff: [true, false],
};
const text = (v, max) => {
  let t = String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  return t && t[0].toUpperCase() + t.slice(1);
};
// Antworten ohne Schlusspunkt, damit man die Echte nicht am Stil erkennt
const antwort = (v) => text(v, 60).replace(/[.\s]+$/, "");
const norm = (v) => {
  const t = v.toLowerCase().replace(/ß/g, "ss").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return t.replace(/^(der|die|das|den|dem|ein|eine|einen|einem|einer) (?=.)/, "") || v.trim();
};
const mischen = (a) => {
  a = [...a];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

export class Spiel extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => { this.s = (await ctx.storage.get("s")) || NEU(); });
  }

  async fetch() {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role: "gast" });
    return new Response(null, { status: 101, webSocket: client });
  }

  /* ---------- Verbindungen ---------- */
  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== "object") return;
    const att = ws.deserializeAttachment() || {};
    const s = this.s;
    const raus = (o) => { try { ws.send(JSON.stringify(o)); } catch {} };

    if (m.t === "screen") { ws.serializeAttachment({ role: "screen" }); return this.sende(ws); }
    if (m.t === "login") {
      if (!this.env.HOST_PASSWORD) return raus({ t: "loginfail", msg: "In Cloudflare fehlt noch das Secret HOST_PASSWORD." });
      const token = await this.hostToken();
      if (m.token !== token && m.pw !== this.env.HOST_PASSWORD) {
        await new Promise((r) => setTimeout(r, 800));
        return raus({ t: "loginfail", msg: m.pw ? "Das Passwort stimmt nicht." : "" });
      }
      ws.serializeAttachment({ role: "host" });
      raus({ t: "loginok", token });
      return this.sende(ws);
    }
    if (m.t === "hello") {
      const team = s.teams.find((x) => x.token === m.token);
      ws.serializeAttachment(team ? { role: "team", id: team.id } : { role: "gast" });
      return team ? this.sendeAlle() : this.sende(ws);
    }
    if (m.t === "join") {
      const name = text(m.name, 20);
      if (!name) return raus({ t: "fehler", msg: "Gebt eurem Team einen Namen." });
      let team = s.teams.find((x) => norm(x.name) === norm(name));
      if (team && this.online().has(team.id)) return raus({ t: "fehler", msg: "Diesen Namen gibt es schon. Nehmt einen anderen." });
      if (!team) {
        if (s.teams.length >= 8) return raus({ t: "fehler", msg: "Es sind schon 8 Teams dabei." });
        const frei = [0, 1, 2, 3, 4, 5, 6, 7].find((c) => !s.teams.some((x) => x.color === c));
        team = { id: crypto.randomUUID().slice(0, 8), token: crypto.randomUUID(), name, color: frei, score: 0, written: 0 };
        s.teams.push(team);
      }
      ws.serializeAttachment({ role: "team", id: team.id });
      raus({ t: "joined", token: team.token });
      return this.fertig();
    }
    if (att.role === "team") return this.teamAktion(att.id, m);
    if (att.role === "host") return this.hostAktion(m);
  }
  async webSocketClose(ws) { try { ws.close(); } catch {} this.sendeAlle(ws); }
  async webSocketError(ws) { this.sendeAlle(ws); }

  async hostToken() {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("bluffquiz:" + this.env.HOST_PASSWORD));
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  online(ohne) {
    const set = new Set();
    for (const w of this.ctx.getWebSockets()) {
      if (w === ohne || w.readyState !== 1) continue;
      const a = w.deserializeAttachment();
      if (a?.role === "team") set.add(a.id);
    }
    return set;
  }

  /* ---------- Teams ---------- */
  async teamAktion(id, m) {
    const s = this.s;
    const dabei = s.teams.some((t) => t.id === id) && s.active?.includes(id);
    if (!dabei) return;
    if (s.phase === "write" && m.r === s.key) {
      if (m.t === "draft" || m.t === "submit") {
        if (s.done[id]) return;
        s.drafts[id] = id === s.writer
          ? { q: String(m.q ?? "").slice(0, 160), a: String(m.a ?? "").slice(0, 60) }
          : { l: [0, 1].map((i) => String(m.l?.[i] ?? "").slice(0, 60)) };
        if (m.t === "draft") return this.ctx.storage.put("s", s);
        const fehler = this.pruefe(id);
        if (fehler) return this.anTeam(id, { t: "fehler", msg: fehler });
        s.done[id] = true;
        if (this.schreibenFertig()) this.zusammentragen();
        return this.fertig();
      }
      if (m.t === "undo") { delete s.done[id]; return this.fertig(); }
    }
    if (s.phase === "vote" && m.r === s.key && id !== s.q.author) {
      if (s.locked[id]) return;
      if (m.t === "pick" || m.t === "lock") {
        const o = s.opts[m.i];
        if (!o || o.owners.includes(id)) return;
        s.votes[id] = m.i;
        if (m.t === "pick") return this.ctx.storage.put("s", s);
        s.locked[id] = true;
        if (this.tippenFertig()) this.aufloesen();
        return this.fertig();
      }
    }
  }
  pruefe(id) {
    const s = this.s, d = s.drafts[id] || {};
    if (id === s.writer) {
      if (text(d.q, 160).length < 5) return "Schreibt zuerst eine Frage.";
      if (!antwort(d.a)) return "Es fehlt noch die richtige Antwort.";
      return "";
    }
    const [a, b] = d.l.map(antwort);
    if (!a || !b) return "Es braucht zwei erfundene Antworten.";
    if (norm(a) === norm(b)) return "Die zwei Antworten sind gleich. Erfindet noch eine andere.";
    // Nur das Frage-Team darf das erfahren, alle anderen würden sonst die Lösung kennen
    if (id === s.q.author && [a, b].some((x) => norm(x) === norm(s.q.truth))) return "Das ist die richtige Antwort. Ihr müsst eine falsche erfinden.";
    return "";
  }
  schreibenFertig() { const s = this.s; return !s.paused && s.active.length > 0 && s.active.every((id) => s.done[id]); }
  tippenFertig() {
    const s = this.s, w = s.active.filter((id) => id !== s.q.author);
    return !s.paused && w.every((id) => s.locked[id]);
  }

  /* ---------- Ablauf ---------- */
  reserve() {
    const s = this.s;
    let frei = FRAGEN.map((_, i) => i).filter((i) => !s.used.includes(i));
    if (!frei.length) { s.used = []; frei = FRAGEN.map((_, i) => i); }
    const i = frei[Math.floor(Math.random() * frei.length)];
    s.used.push(i);
    return { text: FRAGEN[i][0], truth: antwort(FRAGEN[i][1]), author: null };
  }
  neueRunde() {
    const s = this.s;
    s.round++;
    s.notice = "";
    if (s.round > 1 && !s.next) s.notice = "Es kam keine Frage rechtzeitig, darum gibt es eine Ersatzfrage.";
    s.q = s.next || this.reserve();
    s.next = null;
    const on = this.online();
    s.active = s.teams.map((t) => t.id);
    // Wer schreibt die nächste Frage? Reihum, nie das Team der aktuellen Frage.
    s.writer = null;
    if (s.round < s.settings.rounds) {
      const k = s.teams.filter((t) => t.id !== s.q.author);
      const da = k.filter((t) => on.has(t.id));
      const w = (da.length ? da : k).reduce((a, b) => (b.written < a.written ? b : a));
      w.written++;
      s.writer = w.id;
    }
    this.schreiben();
  }
  schreiben() {
    const s = this.s;
    Object.assign(s, { phase: "write", key: crypto.randomUUID().slice(0, 8), done: {}, drafts: {}, opts: [], votes: {}, locked: {}, gains: {} });
    this.uhr(s.settings.write);
  }
  uhr(sek) { this.s.paused = null; this.s.deadline = sek ? Date.now() + sek * 1000 : null; }

  zusammentragen() {
    const s = this.s, map = new Map(), wahr = norm(s.q.truth);
    for (const id of s.active) {
      if (id === s.writer) continue;
      for (const roh of s.drafts[id]?.l || []) {
        const t = antwort(roh), n = t && norm(t);
        if (!t || n === wahr) continue;
        if (!map.has(n)) map.set(n, { text: t, truth: false, owners: [] });
        const o = map.get(n);
        if (!o.owners.includes(id)) o.owners.push(id);
      }
    }
    if (!map.size) {
      s.notice = "Es fehlen noch erfundene Antworten. Ihr habt 30 Sekunden mehr.";
      for (const id of s.active) if (id !== s.writer) delete s.done[id];
      return this.uhr(30);
    }
    // Zuerst von jedem Team eine Antwort, dann mit den restlichen auffüllen
    const alle = mischen([...map.values()]), wahl = [], ziel = s.settings.options - 1;
    for (const id of mischen(s.active)) {
      if (wahl.length >= ziel || wahl.some((o) => o.owners.includes(id))) continue;
      const o = alle.find((x) => x.owners.includes(id));
      if (o) wahl.push(o);
    }
    for (const o of alle) if (wahl.length < ziel && !wahl.includes(o)) wahl.push(o);
    s.opts = mischen([...wahl, { text: s.q.truth, truth: true, owners: [] }]);

    const d = s.drafts[s.writer];
    if (s.writer && d && text(d.q, 160).length >= 5 && antwort(d.a))
      s.next = { text: text(d.q, 160), truth: antwort(d.a), author: s.writer };
    s.phase = "vote";
    s.notice = "";
    this.uhr(s.settings.vote);
  }
  aufloesen() {
    const s = this.s;
    s.gains = {};
    const plus = (id) => { const t = s.teams.find((x) => x.id === id); if (t) { t.score++; s.gains[id] = (s.gains[id] || 0) + 1; } };
    for (const [id, i] of Object.entries(s.votes)) {
      if (s.opts[i].truth) plus(id);
      else if (s.settings.bluff) s.opts[i].owners.forEach(plus);
    }
    s.phase = "reveal";
    this.uhr(s.settings.reveal);
  }
  weiter() {
    const s = this.s;
    if (s.phase === "write") this.zusammentragen();
    else if (s.phase === "vote") this.aufloesen();
    else if (s.phase === "reveal") {
      if (s.round >= s.settings.rounds) this.ende();
      else if (s.teams.length >= 2) this.neueRunde();
      else this.uhr(0);
    }
  }
  ende() { this.s.phase = "end"; this.s.notice = ""; this.uhr(0); }

  async alarm() {
    const s = this.s;
    if (!s.deadline || s.paused) return;
    if (Date.now() < s.deadline) return this.ctx.storage.setAlarm(s.deadline + 700);
    this.weiter();
    return this.fertig();
  }

  /* ---------- Host ---------- */
  async hostAktion(m) {
    const s = this.s, laeuft = ["write", "vote", "reveal"].includes(s.phase);
    const team = s.teams.find((t) => t.id === m.id);
    if (m.t === "set" && ERLAUBT[m.k]?.includes(m.v)) {
      if (m.k === "rounds" && s.phase !== "lobby") return;
      s.settings[m.k] = m.v;
    } else if (m.t === "start" && s.phase === "lobby" && s.teams.length >= 2) {
      s.round = 0; s.next = null;
      for (const t of s.teams) { t.score = 0; t.written = 0; }
      this.neueRunde();
    } else if (m.t === "next" && laeuft && m.r === s.key + s.phase) this.weiter();
    else if (m.t === "pause" && laeuft) {
      if (s.paused) {
        const rest = s.paused;
        s.paused = null;
        s.deadline = rest > 0 ? Date.now() + rest : null;
        if (s.phase === "write" && this.schreibenFertig()) this.zusammentragen();
        else if (s.phase === "vote" && this.tippenFertig()) this.aufloesen();
      } else { s.paused = s.deadline ? Math.max(1000, s.deadline - Date.now()) : -1; s.deadline = null; }
    } else if (m.t === "plus" && laeuft) {
      if (s.paused > 0) s.paused += 30000; else if (s.deadline) s.deadline += 30000;
    } else if (m.t === "swap" && s.phase === "write") {
      const d = s.drafts[s.writer], f = s.done[s.writer], w = s.writer;
      s.q = this.reserve();
      this.schreiben();
      if (w && d) { s.drafts[w] = d; if (f) s.done[w] = true; }
      s.notice = "Die Frage wurde ausgetauscht. Bitte neue Antworten erfinden.";
    } else if (m.t === "score" && team && (m.d === 1 || m.d === -1)) team.score = Math.max(0, team.score + m.d);
    else if (m.t === "kick" && team) {
      s.teams = s.teams.filter((t) => t !== team);
      if (s.active) s.active = s.active.filter((x) => x !== m.id);
      if (s.votes) delete s.votes[m.id];
      if (s.writer === m.id) s.writer = null;
      if (s.phase === "write" && this.schreibenFertig()) this.zusammentragen();
      else if (s.phase === "vote" && this.tippenFertig()) this.aufloesen();
    } else if (m.t === "end" && laeuft) this.ende();
    else if (m.t === "lobby" && s.phase === "end") {
      s.phase = "lobby"; s.round = 0; s.active = []; s.next = null;
      for (const t of s.teams) t.score = 0;
    } else return;
    return this.fertig();
  }

  /* ---------- Speichern und senden ---------- */
  async fertig() {
    const s = this.s;
    this.sendeAlle();
    await this.ctx.storage.put("s", s);
    if (s.deadline && !s.paused) await this.ctx.storage.setAlarm(s.deadline + 700);
    else await this.ctx.storage.deleteAlarm();
  }
  anTeam(id, o) {
    for (const w of this.ctx.getWebSockets()) if (w.deserializeAttachment()?.id === id) try { w.send(JSON.stringify(o)); } catch {}
  }
  sendeAlle(ohne) {
    const on = this.online(ohne);
    for (const w of this.ctx.getWebSockets()) if (w !== ohne) this.sende(w, on);
  }
  sende(ws, on = this.online()) {
    const a = ws.deserializeAttachment() || {};
    if (a.role === "team" && !this.s.teams.some((t) => t.id === a.id)) {
      ws.serializeAttachment({ role: "gast" });
      a.role = "gast"; a.id = null;
    }
    try { ws.send(JSON.stringify(this.sicht(a, on))); } catch {}
  }
  // Schickt nur, was diese Ansicht wissen darf. Die Lösung kommt erst bei der Auflösung.
  sicht(a, on) {
    const s = this.s, spiel = !["lobby", "end"].includes(s.phase), auf = s.phase === "reveal";
    const o = {
      t: "state", now: Date.now(), phase: s.phase, round: s.round, rounds: s.settings.rounds, deadline: s.deadline,
      paused: s.paused, notice: s.notice, bluff: s.settings.bluff, key: s.key,
      teams: s.teams.map((t) => ({
        id: t.id, name: t.name, color: t.color, score: t.score, on: on.has(t.id),
        in: spiel && s.active.includes(t.id), writer: spiel && s.writer === t.id, author: spiel && s.q.author === t.id,
        done: s.phase === "write" ? !!s.done[t.id] : s.phase === "vote" ? !!s.locked[t.id] : false,
        gain: auf ? s.gains[t.id] || 0 : 0,
      })),
    };
    if (spiel) {
      o.q = s.q.text;
      if (s.phase !== "write")
        o.opts = s.opts.map((x, i) => auf
          ? { text: x.text, truth: x.truth, owners: x.owners, votes: Object.keys(s.votes).filter((id) => s.votes[id] === i) }
          : { text: x.text });
    }
    if (a.role === "host") o.settings = s.settings;
    if (a.role === "team") {
      o.me = { id: a.id };
      if (s.phase === "write") { o.me.draft = s.drafts[a.id] || null; if (s.q.author === a.id) o.me.truth = s.q.truth; }
      if (s.phase === "vote") { o.me.pick = s.votes[a.id] ?? null; o.me.own = s.opts.flatMap((x, i) => (x.owners.includes(a.id) ? [i] : [])); }
      if (s.phase === "vote" && s.q.author === a.id) o.me.truth = s.q.truth;
    }
    return o;
  }
}
