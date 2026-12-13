// War Zone India - server (accounts, UID, friends, online rooms)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 3000;
const SECRET = process.env.SECRET || 'war-zone-india-change-me';
const FILE = path.join(process.env.DATA_DIR || __dirname, 'wz-data.json');
let pool = null;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false } });
}
const users = {}, byName = {}, conns = new Map(), rooms = new Map();
let dirty = new Set();
const add = u => { users[u.uid] = u; byName[u.name.toLowerCase()] = u.uid; };
async function load() {
  if (pool) {
    await pool.query('create table if not exists wz_users(uid text primary key, data jsonb not null)');
    (await pool.query('select data from wz_users')).rows.forEach(r => add(r.data));
  } else { try { JSON.parse(fs.readFileSync(FILE, 'utf8')).forEach(add); } catch (e) {} }
  console.log('users loaded:', Object.keys(users).length, pool ? '(postgres)' : '(file)');
}
const save = u => dirty.add(u.uid);
setInterval(async () => {
  if (!dirty.size) return;
  const ids = [...dirty]; dirty = new Set();
  try {
    if (pool) for (const id of ids) await pool.query('insert into wz_users(uid,data) values($1,$2) on conflict(uid) do update set data=$2', [id, users[id]]);
    else fs.writeFileSync(FILE, JSON.stringify(Object.values(users)));
  } catch (e) { console.log('save error', e.message); }
}, 2000);

const hash = (p, s) => crypto.scryptSync(p, s, 32).toString('hex');
const token = u => crypto.createHmac('sha256', SECRET).update(u.uid + u.ph).digest('hex');
const prof = u => ({ uid: u.uid, name: u.name, rp: u.rp, xp: u.xp, matches: u.matches, wins: u.wins, sh: u.sh, gold: u.gold, dia: u.dia, own: u.own });
const send = (ws, m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
const num = (v, lo, hi, d) => { v = +v; return Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.floor(v))) : d; };
function newUid() { let id; do { id = String(Math.floor(1e9 + Math.random() * 9e9)); } while (users[id]); return id; }

function friendsOf(u) {
  return {
    t: 'friends',
    f: u.fr.map(i => users[i]).filter(Boolean).map(x => ({ uid: x.uid, n: x.name, on: conns.has(x.uid), rp: x.rp })),
    rq: u.rin.map(i => users[i]).filter(Boolean).map(x => ({ uid: x.uid, n: x.name })),
    out: u.rout
  };
}
const pushF = id => { const u = users[id], w = conns.get(id); if (u && w) send(w, friendsOf(u)); };
const pull = (a, v) => { const i = a.indexOf(v); if (i >= 0) a.splice(i, 1); };

function leave(ws) {
  if (!ws.room) return;
  const r = rooms.get(ws.room);
  if (r) { r.m.delete(ws.u); r.d = 1; if (!r.m.size) rooms.delete(ws.room); }
  ws.room = null;
}
setInterval(() => {
  for (const r of rooms.values()) {
    if (!r.d) continue; r.d = 0;
    for (const [id, w] of r.m) {
      send(w, { t: 'peers', list: [...r.m].filter(([i]) => i !== id).map(([i, x]) => ({ id: i, n: users[i].name, pres: x.pres })) });
    }
  }
}, 100);

function login(ws, u) {
  ws.u = u.uid; const old = conns.get(u.uid); if (old && old !== ws) { send(old, { t: 'err', m: 'Dusre device se login hua' }); old.u = null; }
  conns.set(u.uid, ws);
  send(ws, { t: 'auth', ok: 1, k: token(u), prof: prof(u) });
  send(ws, friendsOf(u)); u.fr.forEach(pushF);
}
function logout(ws) {
  if (!ws.u) return; leave(ws);
  const u = users[ws.u]; if (conns.get(ws.u) === ws) conns.delete(ws.u);
  ws.u = null; if (u) u.fr.forEach(pushF);
}

function handle(ws, m) {
  const me = ws.u ? users[ws.u] : null;
  switch (m.t) {
    case 'reg': {
      const n = String(m.u || ''), p = String(m.p || '');
      if (!/^[A-Za-z0-9_]{3,12}$/.test(n)) return send(ws, { t: 'auth', ok: 0, m: 'Username 3-12 akshar (A-Z, 0-9, _)' });
      if (p.length < 4 || p.length > 40) return send(ws, { t: 'auth', ok: 0, m: 'Password 4+ akshar ka rakho' });
      if (byName[n.toLowerCase()]) return send(ws, { t: 'auth', ok: 0, m: 'Ye username le liya gaya hai' });
      const salt = crypto.randomBytes(8).toString('hex');
      const u = { uid: newUid(), name: n, salt, ph: hash(p, salt), rp: 0, xp: 0, matches: 0, wins: 0, sh: 0xff9933, gold: 300, dia: 20, own: [], fr: [], rin: [], rout: [] };
      add(u); save(u); return login(ws, u);
    }
    case 'login': {
      const u = users[byName[String(m.u || '').toLowerCase()]];
      if (!u || hash(String(m.p || ''), u.salt) !== u.ph) { ws.bad = (ws.bad || 0) + 1; if (ws.bad > 8) ws.close(); return send(ws, { t: 'auth', ok: 0, m: 'Username ya password galat hai' }); }
      return login(ws, u);
    }
    case 'tok': {
      const u = users[String(m.uid)];
      if (!u || token(u) !== m.k) return send(ws, { t: 'auth', ok: 0, m: '' });
      return login(ws, u);
    }
    case 'logout': return logout(ws);
  }
  if (!me) return;
  switch (m.t) {
    case 'save': {
      const p = m.prof || {};
      me.rp = num(p.rp, 0, 5000, me.rp); me.xp = num(p.xp, 0, 1e7, me.xp); me.matches = num(p.matches, 0, 1e5, me.matches); me.wins = num(p.wins, 0, 1e5, me.wins);
      me.gold = num(p.gold, 0, 1e7, me.gold); me.dia = num(p.dia, 0, 1e7, me.dia); me.sh = num(p.sh, 0, 0xffffff, me.sh);
      if (Array.isArray(p.own)) me.own = p.own.slice(0, 20).map(x => num(x, 0, 0xffffff, 0));
      return save(me);
    }
    case 'find': {
      const t = users[String(m.uid)];
      if (!t || t === me) return send(ws, { t: 'found', uid: String(m.uid), n: null });
      return send(ws, { t: 'found', uid: t.uid, n: t.name, on: conns.has(t.uid), fr: me.fr.includes(t.uid) });
    }
    case 'friends': return send(ws, friendsOf(me));
    case 'freq': {
      const t = users[String(m.uid)];
      if (!t || t === me || me.fr.includes(t.uid)) return;
      if (me.rin.includes(t.uid)) { pull(me.rin, t.uid); pull(t.rout, me.uid); me.fr.push(t.uid); t.fr.push(me.uid); }
      else { if (!me.rout.includes(t.uid)) me.rout.push(t.uid); if (!t.rin.includes(me.uid)) t.rin.push(me.uid); }
      save(me); save(t); pushF(me.uid); pushF(t.uid); return;
    }
    case 'facc': {
      const t = users[String(m.uid)]; if (!t || !me.rin.includes(t.uid)) return;
      pull(me.rin, t.uid); pull(t.rout, me.uid);
      if (!me.fr.includes(t.uid)) me.fr.push(t.uid); if (!t.fr.includes(me.uid)) t.fr.push(me.uid);
      save(me); save(t); pushF(me.uid); pushF(t.uid); return;
    }
    case 'fdec': {
      const t = users[String(m.uid)]; if (!t) return; pull(me.rin, t.uid); pull(t.rout, me.uid);
      save(me); save(t); pushF(me.uid); pushF(t.uid); return;
    }
    case 'fdel': {
      const t = users[String(m.uid)]; if (!t) return; pull(me.fr, t.uid); pull(t.fr, me.uid);
      save(me); save(t); pushF(me.uid); pushF(t.uid); return;
    }
    case 'inv': {
      const t = users[String(m.to)], w = t && conns.get(t.uid);
      if (t && w && me.fr.includes(t.uid)) send(w, { t: 'inv', from: me.name, code: String(m.code || '').slice(0, 6) });
      return;
    }
    case 'join': {
      leave(ws);
      const code = String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6); if (!code) return;
      let r = rooms.get(code); if (!r) { r = { m: new Map(), h: code === 'PUBLIC', d: 1 }; rooms.set(code, r); }
      if (r.m.size >= (r.h ? 24 : 6)) return send(ws, { t: 'err', m: 'Room full hai' });
      r.m.set(ws.u, ws); ws.room = code; ws.pres = {}; r.d = 1;
      return send(ws, { t: 'room', code, h: r.h });
    }
    case 'pres': {
      if (!ws.room || !m.p) return;
      for (const k of ['x', 'y', 'z', 'r', 'hp', 'in', 'sh', 'go']) if (typeof m.p[k] === 'number' && Number.isFinite(m.p[k])) ws.pres[k] = m.p[k];
      if (m.p.mode === 'br' || m.p.mode === 'cs') ws.pres.mode = m.p.mode;
      const r = rooms.get(ws.room); if (r) r.d = 1; return;
    }
    case 'hit': case 'kill': {
      const r = rooms.get(ws.room); if (!r || !r.h) return;
      const t = r.m.get(String(m.to)); if (!t || t === ws) return;
      if (m.t === 'hit') send(t, { t: 'hit', from: ws.u, d: num(m.d, 0, 120, 0) }); else send(t, { t: 'kill' });
    }
  }
}

const server = http.createServer((q, s) => {
  if (q.url.startsWith('/health')) { s.end('ok'); return; }
  s.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  fs.createReadStream(path.join(__dirname, 'index.html')).pipe(s);
});
const wss = new WebSocketServer({ server, maxPayload: 4096 });
wss.on('connection', ws => {
  ws.alive = true; ws.on('pong', () => ws.alive = true);
  ws.on('message', d => { try { handle(ws, JSON.parse(d)); } catch (e) {} });
  ws.on('close', () => logout(ws));
});
setInterval(() => wss.clients.forEach(w => { if (!w.alive) return w.terminate(); w.alive = false; w.ping(); }), 25000);
load().then(() => server.listen(PORT, () => console.log('War Zone India server on', PORT)));
