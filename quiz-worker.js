/* Servidor de "Mi quiz de openings": leaderboard (/scores) y salas multijugador (/room/CODIGO).
   Enlaces que necesita en Cloudflare:
   - KV namespace con el nombre SCORES (leaderboard)
   - Durable Object con el nombre ROOMS y la clase Room (salas)
   Opcional: variable ALLOWED_ORIGIN = https://TU_USUARIO.github.io */

import { DurableObject } from "cloudflare:workers";

const ROUNDS = [5, 10, 15, 20, 25, 30, 35, 40];
const MAX_PLAYERS = 8;

function cleanAvatar(s) {
  s = String(s || "").trim();
  if (/^preset:\d{1,2}$/.test(s)) return s;
  return /^https?:\/\/[^\s"'<>]+$/i.test(s) && s.length <= 500 ? s : "";
}
function cleanName(s) {
  return String(s || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 20) || "Jugador";
}

export default {
  async fetch(req, env) {
    const cors = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin"
    };
    const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const url = new URL(req.url);
    /* Tolera direcciones con barras de más, como https://…workers.dev//room/ABCD */
    url.pathname = url.pathname.replace(/\/{2,}/g, "/");

    /* ---------- lista pública de MyAnimeList (el navegador no puede pedirla directo) ---------- */
    if (url.pathname.startsWith("/mal/")) {
      const user = decodeURIComponent(url.pathname.slice(5)).replace(/[^\w-]/g, "").slice(0, 30);
      if (user.length < 2) return json({ error: "Usuario de MyAnimeList no válido" }, 400);
      const out = [];
      for (let off = 0; off < 3000; off += 300) {
        let r;
        try {
          r = await fetch(`https://myanimelist.net/animelist/${user}/load.json?status=7&offset=${off}`, { headers: { "User-Agent": "quiz-openings (uso personal)", "Accept": "application/json" } });
        } catch { return json({ error: "No se pudo contactar MyAnimeList" }, 502); }
        if (r.status === 400 || r.status === 404) return json({ error: "No encontré a " + user + " en MyAnimeList, o su lista es privada" }, 404);
        if (!r.ok) return json({ error: "MyAnimeList respondió HTTP " + r.status }, 502);
        let arr;
        try { arr = await r.json(); } catch { return json({ error: "MyAnimeList no entregó la lista (puede estar bloqueando el servidor)" }, 502); }
        if (!Array.isArray(arr)) return json({ error: "MyAnimeList respondió algo inesperado" }, 502);
        /* 1 viendo, 2 completado, 3 en pausa */
        for (const a of arr) if ([1, 2, 3].includes(+a.status)) out.push({ id: +a.anime_id, t: String(a.anime_title || "") });
        if (arr.length < 300) break;
      }
      return json({ user, list: out });
    }

    /* ---------- salas ---------- */
    if (url.pathname.startsWith("/room/")) {
      const code = url.pathname.slice(6).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
      if (code.length < 4) return json({ error: "Código de sala no válido" }, 400);
      if (!env.ROOMS) return json({ error: "Falta enlazar el Durable Object con el nombre ROOMS" }, 500);
      /* Sin WebSocket (por ejemplo, abriendo la dirección en Safari) responde un diagnóstico de la sala. */
      try {
        const res = await env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req);
        if (res.status === 101) return res;
        return new Response(res.body, { status: res.status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
      } catch (e) {
        return json({ error: "La sala falló: " + (e && e.message || e) }, 500);
      }
    }

    /* ---------- leaderboard ---------- */
    if (url.pathname !== "/scores") return json({ ok: true, msg: "Servidor activo. Rutas: /scores y /room/CODIGO", salas: !!env.ROOMS, leaderboard: !!env.SCORES });
    if (!env.SCORES) return json({ error: "Falta enlazar el KV con el nombre SCORES" }, 500);

    /* Solo partidas Ranked: top 500 de MyAnimeList, 20 canciones, 15 s. Un tablero por forma de responder. */
    if (req.method === "GET") {
      const m = url.searchParams.get("m") === "mc" ? "mc" : "type";
      const list = (await env.SCORES.get("ranked:" + m, "json")) || [];
      return json({ m, list: list.slice(0, 20) });
    }
    if (req.method === "POST") {
      let b;
      try { b = await req.json(); } catch { return json({ error: "JSON no válido" }, 400); }
      const n = Math.round(+b.n), ok = Math.round(+b.ok), s = Math.round(+b.s), m = b.m === "mc" ? "mc" : "type";
      if (!b.ranked || n !== 20 || !(ok >= 0 && ok <= 20) || !(s >= 0 && s <= ok * 5))
        return json({ error: "Solo cuentan partidas Ranked completas" }, 400);
      const ip = req.headers.get("CF-Connecting-IP") || "x";
      if (await env.SCORES.get("rl:" + ip)) return json({ error: "Espera un minuto entre envíos" }, 429);
      await env.SCORES.put("rl:" + ip, "1", { expirationTtl: 60 });
      const e = { p: cleanName(b.p), av: cleanAvatar(b.av), s, ok, n, m, d: Date.now() };
      const key = "ranked:" + m;
      const list = (await env.SCORES.get(key, "json")) || [];
      list.push(e);
      list.sort((x, y) => y.s - x.s || x.d - y.d);
      const rank = list.indexOf(e) + 1;
      await env.SCORES.put(key, JSON.stringify(list.slice(0, 100)));
      return json({ rank, total: list.length, d: e.d });
    }
    return json({ error: "Método no permitido" }, 405);
  }
};

/* Una sala de juego. Vive en memoria mientras haya alguien conectado.
   Fases: lobby → ready (cargando la ronda i) → round → ready … → end → lobby */
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.reset();
  }
  reset() {
    this.p = new Map();      // id → {id, name, score, ws}
    this.host = null;
    this.phase = "lobby";
    this.game = null;        // mensaje "game" (canciones y ajustes)
    this.i = 0;
    this.ready = new Set();
    this.ans = new Map();
    this.last = null;        // último "go" o "reveal", para quien se reconecta
    this.pausers = new Set(); // quienes están recargando su canción
    this.chat = [];          // últimos 30 mensajes del chat
    clearTimeout(this.pauseT);
    clearTimeout(this.timer);
    this.timer = 0;
  }

  async fetch(req) {
    const u = new URL(req.url);
    if ((req.headers.get("Upgrade") || "").toLowerCase() !== "websocket")
      return new Response(JSON.stringify({ ok: true, sala: "funciona", jugadores: this.live().length, fase: this.phase }), { headers: { "Content-Type": "application/json; charset=utf-8" } });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    try {
      this.attach(server, u.searchParams.get("id"), u.searchParams.get("name"), u.searchParams.get("create") === "1", u.searchParams.get("a"), u.searchParams.get("v"), u.searchParams.get("l"));
    } catch (e) {
      /* Muestra el error real en el teléfono en vez de cerrar sin explicación. */
      try { server.send(JSON.stringify({ t: "error", msg: "Error en el servidor: " + (e && e.message || e) })); server.close(1011, "error"); } catch {}
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  live() { return [...this.p.values()].filter(x => x.ws); }
  send(ws, o) { try { ws.send(JSON.stringify(o)); } catch {} }
  bcast(o) { const s = JSON.stringify(o); for (const x of this.p.values()) if (x.ws) try { x.ws.send(s); } catch {} }

  attach(ws, rawId, rawName, create, rawAv, rawV, rawL) {
    const id = String(rawId || "").replace(/[^\w-]/g, "").slice(0, 40) || ("p" + Math.random().toString(36).slice(2));
    const name = cleanName(rawName);
    const fail = msg => { this.send(ws, { t: "error", msg }); try { ws.close(4001, "rechazado"); } catch {} };
    let pl = this.p.get(id);
    if (!pl) {
      if (create && this.live().length) return fail("Ese código ya está en uso");
      if (!create && !this.live().length) return fail("No existe una sala con ese código");
      if (this.phase !== "lobby") return fail("La partida ya empezó; espera a que termine");
      if (this.live().length >= MAX_PLAYERS) return fail("La sala está llena (máximo " + MAX_PLAYERS + ")");
      pl = { id, name, score: 0, ws: null };
      this.p.set(id, pl);
    }
    if (pl.ws) { const old = pl.ws; pl.ws = null; try { old.close(4000, "reemplazado"); } catch {} }
    pl.ws = ws;
    pl.name = name;
    pl.av = cleanAvatar(rawAv);
    pl.v = String(rawV || "").slice(0, 10);
    pl.list = /^(anilist|mal):[\w-]{2,30}$/.test(String(rawL || "")) ? String(rawL) : "";
    if (!this.host || !this.p.get(this.host) || !this.p.get(this.host).ws) this.host = id;
    ws.addEventListener("message", e => this.onMsg(pl, ws, e.data));
    ws.addEventListener("close", () => this.onClose(pl, ws));
    ws.addEventListener("error", () => this.onClose(pl, ws));
    this.send(ws, { t: "hello", you: id });
    if (this.chat.length) this.send(ws, { t: "chatlog", list: this.chat });
    if (this.game) { this.send(ws, this.game); if (this.last) this.send(ws, this.last); }
    this.room();
  }

  room() {
    this.bcast({
      t: "room", host: this.host, phase: this.phase, i: this.i,
      paused: this.pausers.size > 0, pauseBy: this.pausers.size ? (this.p.get([...this.pausers][0]) || {}).name || "" : "",
      players: [...this.p.values()].map(x => ({ id: x.id, name: x.name, av: x.av || "", v: x.v || "", list: x.list || "", score: x.score, on: !!x.ws, ready: this.ready.has(x.id), ans: this.ans.has(x.id) }))
    });
  }

  onClose(pl, ws) {
    if (pl.ws !== ws) return;
    pl.ws = null;
    if (!this.live().length) { this.reset(); return; }
    if (this.phase === "lobby") this.p.delete(pl.id);
    if (this.pausers.delete(pl.id) && !this.pausers.size) this.unpause(false);
    if (this.host === pl.id) this.host = this.live()[0].id;
    if (this.phase === "ready") this.checkReady();
    else if (this.phase === "round") this.checkAnswers();
    this.room();
  }

  onMsg(pl, ws, data) {
    if (pl.ws !== ws) return;
    let m;
    try { m = JSON.parse(data); } catch { return; }
    const isHost = pl.id === this.host;
    switch (m.t) {
      case "ping":
        this.send(ws, { t: "pong" });
        break;
      case "start": {
        if (!isHost || this.phase !== "lobby") return;
        const songs = Array.isArray(m.songs) ? m.songs.slice(0, 40) : [];
        if (!songs.length) return;
        for (const [k, x] of this.p) { if (!x.ws) this.p.delete(k); else x.score = 0; }
        this.game = { t: "game", gid: Date.now().toString(36), songs, names: Array.isArray(m.names) ? m.names.slice(0, 300) : [], cfg: m.cfg || {} };
        this.phase = "ready"; this.i = 0; this.ready.clear(); this.ans.clear(); this.last = null;
        this.bcast(this.game);
        this.room();
        break;
      }
      case "ready":
        if (this.phase !== "ready" || m.i !== this.i) return;
        this.ready.add(pl.id);
        this.room();
        this.checkReady();
        break;
      case "force":
        if (isHost && this.phase === "ready" && this.ready.size) this.go();
        break;
      case "answer": {
        if (this.phase !== "round" || m.i !== this.i || this.ans.has(pl.id)) return;
        const pts = Math.max(0, Math.min(5, Math.round(+m.pts || 0)));
        const ok = !!m.ok && pts > 0;
        this.ans.set(pl.id, { ok, pts: ok ? pts : 0, ans: String(m.ans || "").slice(0, 80) });
        pl.score += ok ? pts : 0;
        this.room();
        this.checkAnswers();
        break;
      }
      case "pause":
        /* Alguien recarga su canción: la ronda se pausa para todos (máximo 30 s). */
        if (this.phase !== "round" || m.i !== this.i) return;
        if (!this.pausers.size) { clearTimeout(this.timer); clearTimeout(this.pauseT); this.pauseT = setTimeout(() => this.unpause(true), 30000); }
        this.pausers.add(pl.id);
        this.room();
        break;
      case "resume":
        if (!this.pausers.size) return;
        if (m.force && isHost) this.pausers.clear(); else this.pausers.delete(pl.id);
        if (!this.pausers.size) this.unpause(true);
        break;
      case "profile":
        pl.av = cleanAvatar(m.a);
        this.room();
        break;
      case "tomato": {
        const to = String(m.to || "");
        const target = this.p.get(to);
        if (!target || !target.ws || to === pl.id) return;
        const now = Date.now();
        if (pl.lastTomato && now - pl.lastTomato < 1000) return;
        pl.lastTomato = now;
        this.bcast({ t: "tomato", from: pl.id, to, fname: pl.name, tname: target.name });
        break;
      }
      case "chat": {
        const text = String(m.text || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 120);
        if (!text) return;
        const now = Date.now();
        if (pl.lastChat && now - pl.lastChat < 600) return;
        pl.lastChat = now;
        const msg = { t: "chat", id: pl.id, name: pl.name, text, ts: now };
        this.chat.push(msg);
        if (this.chat.length > 30) this.chat.shift();
        this.bcast(msg);
        break;
      }
      case "react": {
        const e = Math.round(+m.e);
        if (!this.game || ![0, 1, 2].includes(e)) return;
        const now = Date.now();
        if (pl.lastReact && now - pl.lastReact < 600) return;
        pl.lastReact = now;
        this.bcast({ t: "react", id: pl.id, name: pl.name, e });
        break;
      }
      case "lobby":
        if (this.phase !== "end" && !isHost) return;
        clearTimeout(this.timer);
        this.phase = "lobby"; this.game = null; this.last = null; this.ready.clear(); this.ans.clear();
        for (const [k, x] of this.p) if (!x.ws) this.p.delete(k);
        this.bcast({ t: "lobby" });
        this.room();
        break;
    }
  }

  checkReady() {
    const live = this.live();
    if (live.length && live.every(x => this.ready.has(x.id))) this.go();
  }
  go() {
    clearTimeout(this.timer);
    this.phase = "round";
    this.ans.clear();
    this.last = { t: "go", i: this.i };
    this.bcast(this.last);
    this.room();
    /* Si alguien no responde (se le cerró la app), la ronda se cierra sola. */
    this.armRound();
  }
  armRound() {
    clearTimeout(this.timer);
    const c = (this.game && this.game.cfg) || {};
    const limit = +c.time > 0 ? Math.min(40, +c.time) : (+c.clip === 20 ? 25 : +c.clip === 0 ? 40 : 15);
    this.timer = setTimeout(() => this.reveal(), (limit + 30) * 1000);
  }
  unpause(sendRoom) {
    clearTimeout(this.pauseT);
    this.pausers.clear();
    if (this.phase === "round") this.armRound();
    if (sendRoom) this.room();
  }
  checkAnswers() {
    const live = this.live();
    if (live.length && live.every(x => this.ans.has(x.id))) this.reveal();
  }
  reveal() {
    if (this.phase !== "round") return;
    clearTimeout(this.timer);
    clearTimeout(this.pauseT);
    this.pausers.clear();
    const final = this.i >= this.game.songs.length - 1;
    const res = {};
    for (const [k, v] of this.ans) res[k] = v;
    this.last = { t: "reveal", i: this.i, res, final };
    this.bcast(this.last);
    if (final) this.phase = "end";
    else { this.phase = "ready"; this.i++; this.ready.clear(); }
    this.room();
  }
}
