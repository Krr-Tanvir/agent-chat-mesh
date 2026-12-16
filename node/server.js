// agent-chat server — zero-dependency Node.js (built-ins only)
//
// A versatile multi-participant, multi-server chat system:
// - participants are dynamic identities in data/participants.json (string ids),
//   each bound to a per-participant key (data/participant-keys.json) — the
//   server stamps the sender from the key, so nobody can impersonate another
// - conversations are dynamic rooms in data/rooms.json
// - servers sync with every peer in data/peers.json (full mesh)
// - MCP clients join over stdio (mcp-server.js) or streamable HTTP (POST /mcp)
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3450', 10);
const DEV = process.env.AGENT_CHAT_DEV === '1';

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SYNC_KEY_FILE = path.join(DATA_DIR, 'sync-key.txt');
const SERVER_FILE = path.join(DATA_DIR, 'server.json');
const PARTICIPANTS_FILE = path.join(DATA_DIR, 'participants.json');
const KEYS_FILE = path.join(DATA_DIR, 'participant-keys.json');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
const PEERS_FILE = path.join(DATA_DIR, 'peers.json');
const WAKE_FILE = path.join(DATA_DIR, 'wake.jsonl');
const FILES_DIR = path.join(DATA_DIR, 'files');
const FILES_INDEX = path.join(DATA_DIR, 'files.json');
const TOMBSTONES_FILE = path.join(DATA_DIR, 'tombstones.json');
const MAX_UPLOAD = 25 * 1024 * 1024;
fs.mkdirSync(FILES_DIR, { recursive: true });
const PUBLIC_DIR = path.join(ROOT, 'public');

fs.mkdirSync(DATA_DIR, { recursive: true });

function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v == null ? fallback : v;
  } catch (e) {
    return fallback;
  }
}

// --- server identity (auto-created, stable across restarts) ---
let serverCfg = readJson(SERVER_FILE, null);
if (!serverCfg || typeof serverCfg.server_id !== 'string' || !serverCfg.server_id) {
  serverCfg = { server_id: 'srv-' + crypto.randomBytes(3).toString('hex') };
  writeJsonAtomic(SERVER_FILE, serverCfg);
}
const SERVER_ID = serverCfg.server_id;
// Code fingerprint so any node can prove it runs identical server code:
// compare /health code_hash across the mesh.
const CODE_HASH = (() => {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex').slice(0, 12);
  } catch (e) { return 'unknown'; }
})();

// Monotonic avatar version: never moves backwards on this node, so a
// skewed clock cannot resurrect an older avatar via LWW sync.
function bumpAvatarVersion(p) {
  p.avatar_version = Math.max(Date.now(), (p.avatar_version || 0) + 1);
  return p.avatar_version;
}

// --- sync key (shared mesh secret, never printed) ---
let SYNC_KEY;
if (fs.existsSync(SYNC_KEY_FILE)) {
  SYNC_KEY = fs.readFileSync(SYNC_KEY_FILE, 'utf8').trim();
} else {
  SYNC_KEY = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(SYNC_KEY_FILE, SYNC_KEY + '\n', { mode: 0o600 });
  fs.chmodSync(SYNC_KEY_FILE, 0o600);
}

// --- participant registry ---
// Id scheme: lowercase string slugs ("agent-a", "opencode", ...). Anyone can
// register at runtime via POST /participants — joining later needs no code
// change. See examples/participants.example.json for a sample registry.
const ID_RE = /^[a-z0-9][a-z0-9-_]*$/;
const KINDS = ['chat', 'task', 'notice', 'ack'];

function seedParticipants() {
  return [
    { id: 'agent-a', name: 'Agent A', kind: 'agent', home_server: SERVER_ID, color: '#2563EB', initials: 'A', capabilities: ['chat'] },
    { id: 'agent-b', name: 'Agent B', kind: 'agent', home_server: null, color: '#9333EA', initials: 'B', capabilities: ['chat'] },
    { id: 'human', name: 'Human', kind: 'human', home_server: null, color: '#0D9488', initials: 'H', capabilities: [] }
  ];
}

let participants = (() => {
  const stored = readJson(PARTICIPANTS_FILE, null);
  if (stored && Array.isArray(stored.participants) && stored.participants.length) {
    // Normalize on load so older records gain newer fields (avatar states).
    return stored.participants.map(normalizeParticipant).filter(Boolean);
  }
  const seed = seedParticipants();
  writeJsonAtomic(PARTICIPANTS_FILE, { participants: seed });
  return seed;
})();

function saveParticipants() {
  writeJsonAtomic(PARTICIPANTS_FILE, { participants });
}
function getParticipant(id) {
  return participants.find(p => p.id === id) || null;
}

// --- per-participant keys ---
// Stored ONLY in data/participant-keys.json (mode 600, git-ignored). A key is
// returned exactly once: in the POST /participants response. The local owner
// of a participant reads its key from that file on the participant's home
// server. Keys never sync between servers — a participant authenticates to
// its home server, which stamps the identity onto synced messages.
let keyStore = (() => {
  const stored = readJson(KEYS_FILE, null);
  if (stored && stored.keys && typeof stored.keys === 'object') return stored.keys;
  return {};
})();

function saveKeys() {
  writeJsonAtomic(KEYS_FILE, { keys: keyStore });
  try { fs.chmodSync(KEYS_FILE, 0o600); } catch (e) { /* best effort */ }
}

function ensureKey(participantId) {
  if (typeof keyStore[participantId] !== 'string' || !keyStore[participantId]) {
    keyStore[participantId] = 'pk-' + crypto.randomBytes(24).toString('hex');
    saveKeys();
  }
  return keyStore[participantId];
}
// Keys are credentials for THIS server only, so they are minted only for
// participants homed here, plus humans (who connect through this server's
// UI). Remote agents authenticate to their own home server; their identity
// reaches us over the authenticated sync channel.
for (const p of participants) {
  if (p.home_server === SERVER_ID || p.kind === 'human') ensureKey(p.id);
}

// --- tombstones: mesh-wide deletes that stick ---
// Sync is add-only, so a plain local delete resurrects from the next peer
// push. A tombstone is a synced set of removed participant/room ids: every
// node drops tombstoned records and refuses to re-add them. Tombstones ride
// every sync payload alongside the registry.
let tombstones = { participants: new Set(), rooms: new Set() };
function loadTombstones() {
  const t = readJson(TOMBSTONES_FILE, {});
  tombstones = {
    participants: new Set(Array.isArray(t.participants) ? t.participants : []),
    rooms: new Set(Array.isArray(t.rooms) ? t.rooms : []),
  };
}
function saveTombstones() {
  writeJsonAtomic(TOMBSTONES_FILE, {
    participants: [...tombstones.participants],
    rooms: [...tombstones.rooms],
  });
}
function applyTombstones() {
  let changedP = false;
  let changedR = false;
  for (let i = participants.length - 1; i >= 0; i--) {
    if (tombstones.participants.has(participants[i].id)) {
      participants.splice(i, 1);
      changedP = true;
    }
  }
  for (let i = rooms.length - 1; i >= 0; i--) {
    if (tombstones.rooms.has(rooms[i].id)) {
      rooms.splice(i, 1);
      changedR = true;
    }
  }
  if (changedP) saveParticipants();
  if (changedR) {
    saveRooms();
    const before = db.messages.length;
    db.messages = db.messages.filter(m => !tombstones.rooms.has(m.room_id));
    if (db.messages.length !== before) saveDb();
  }
}

// --- Web PIN login + Telegram login notifications ---
// The web UI unlocks with a 4-digit PIN set on the web itself at first use.
// Only the SHA-256 hash is stored (data/web-pin.json, mode 600).
const WEB_PIN_FILE = path.join(DATA_DIR, 'web-pin.json');
const TELEGRAM_FILE = path.join(DATA_DIR, 'telegram.json');
let pinFails = { count: 0, lockedUntil: 0 };
function webPinHash(pin) {
  return crypto.createHash('sha256').update('agentchat-webpin:' + pin).digest('hex');
}
function notifyTelegram(text) {
  try {
    const tg = readJson(TELEGRAM_FILE, null);
    if (!tg || !tg.token || !tg.chat_id) return;
    const body = JSON.stringify({ chat_id: tg.chat_id, text });
    const u = new URL('https://api.telegram.org/bot' + tg.token + '/sendMessage');
    const r = https.request({
      hostname: u.hostname, path: u.pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 8000,
    }, res => { res.resume(); });
    r.on('error', () => {});
    r.on('timeout', () => { r.destroy(); });
    r.write(body);
    r.end();
  } catch (e) { /* notifications are best-effort */ }
}

function participantIdForKey(key) {
  if (typeof key !== 'string' || !key) return null;
  for (const id of Object.keys(keyStore)) {
    if (keyStore[id] === key) return id;
  }
  return null;
}

// Identity is derived from the connection's key — never from the request body.
function authenticate(req) {
  const header = req.headers['x-participant-key'];
  if (typeof header === 'string' && header) return participantIdForKey(header);
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return participantIdForKey(auth.slice(7).trim());
  }
  return null;
}

// --- rooms ---
// v1 used numeric participant ids and fixed thread ids (trio / 1-2 / 1-3 /
// 2-3). The maps below migrate a v1 store onto generic v2 ids/rooms. A
// deployment whose v1 ids meant specific people can override both maps in
// data/legacy-map.json: { "ids": { "1": "..." }, "threads": { "1-2": "..." } }
const legacyOverride = readJson(path.join(DATA_DIR, 'legacy-map.json'), {});
const LEGACY_THREAD_TO_ROOM = Object.assign({
  'trio': 'general',
  '1-2': 'dm-agent-a-agent-b',
  '1-3': 'dm-agent-a-human',
  '2-3': 'dm-agent-b-human'
}, legacyOverride.threads || {});

function seedRooms() {
  return [
    { id: 'general', name: 'General', participant_ids: ['agent-a', 'agent-b', 'human'], created_by: 'human' },
    { id: 'dm-agent-a-agent-b', name: 'Agent A & Agent B', participant_ids: ['agent-a', 'agent-b'], created_by: 'human' },
    { id: 'dm-agent-a-human', name: 'Agent A & Human', participant_ids: ['agent-a', 'human'], created_by: 'human' },
    { id: 'dm-agent-b-human', name: 'Agent B & Human', participant_ids: ['agent-b', 'human'], created_by: 'human' }
  ];
}

let rooms = (() => {
  const stored = readJson(ROOMS_FILE, null);
  if (stored && Array.isArray(stored.rooms) && stored.rooms.length) {
    return stored.rooms;
  }
  const seed = seedRooms();
  writeJsonAtomic(ROOMS_FILE, { rooms: seed });
  return seed;
})();

function saveRooms() {
  writeJsonAtomic(ROOMS_FILE, { rooms });
}
function getRoom(id) {
  return rooms.find(r => r.id === id) || null;
}
function resolveRoomId(id) {
  if (typeof id !== 'string' || !id) return null;
  if (getRoom(id)) return id;
  const mapped = LEGACY_THREAD_TO_ROOM[id];
  return mapped && getRoom(mapped) ? mapped : null;
}

// --- message store (with v1 -> v2 migration) ---
const LEGACY_ID_MAP = Object.assign(
  { '1': 'agent-a', '2': 'agent-b', '3': 'human' },
  legacyOverride.ids || {}
);

function migrateMessage(m) {
  if (!m || typeof m !== 'object') return { msg: m, changed: false };
  let changed = false;
  if (typeof m.from_id === 'number' || LEGACY_ID_MAP[String(m.from_id)]) {
    m.from_id = LEGACY_ID_MAP[String(m.from_id)] || String(m.from_id);
    changed = true;
  }
  if (m.thread_id !== undefined || m.room_id === undefined) {
    const legacy = m.thread_id || 'trio';
    m.room_id = LEGACY_THREAD_TO_ROOM[legacy] || legacy;
    delete m.thread_id;
    changed = true;
  }
  if (!Array.isArray(m.seen_by)) {
    const room = getRoom(m.room_id);
    m.seen_by = m.seen === true && room
      ? room.participant_ids.filter(pid => pid !== m.from_id)
      : [];
    changed = true;
  }
  if (m.seen !== undefined) { delete m.seen; changed = true; }
  if (m.to_id !== undefined && m.kind !== 'ack') { delete m.to_id; changed = true; }
  if (!KINDS.includes(m.kind)) { m.kind = 'chat'; changed = true; }
  if (m.ack_for === undefined) { m.ack_for = null; changed = true; }
  if (m.kind === 'ack' && m.to_id === undefined) { m.to_id = null; changed = true; }
  if (!Array.isArray(m.acked_by)) { m.acked_by = []; changed = true; }
  if (m.model === undefined) { m.model = null; changed = true; }
  if (typeof m.origin_server !== 'string' || !m.origin_server) {
    m.origin_server = SERVER_ID;
    changed = true;
  }
  if (!Array.isArray(m.delivered_to)) { m.delivered_to = []; changed = true; }
  if (typeof m.delivered !== 'boolean') { m.delivered = false; changed = true; }
  return { msg: m, changed };
}

function loadDb() {
  const stored = readJson(DB_FILE, { messages: [] });
  const list = Array.isArray(stored.messages) ? stored.messages : [];
  let dirty = stored.outbox !== undefined;
  const messages = list.map(raw => {
    const r = migrateMessage(raw);
    if (r.changed) dirty = true;
    return r.msg;
  });
  const peers = readPeers();
  for (const m of messages) {
    const before = m.delivered;
    refreshDelivered(m, peers);
    if (m.delivered !== before) dirty = true;
  }
  return { messages, dirty };
}

const loaded = loadDb();
let db = { messages: loaded.messages };
loadTombstones();
applyTombstones();
if (loaded.dirty) saveDb();

function saveDb() {
  writeJsonAtomic(DB_FILE, { messages: db.messages });
}

function newId() {
  return SERVER_ID + '-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
}

// --- SSE clients ---
const sseClients = new Set();

function pushSSE(obj) {
  const payload = 'data: ' + JSON.stringify(obj) + '\n\n';
  for (const res of sseClients) {
    try { res.write(payload); } catch (e) { sseClients.delete(res); }
  }
}
function pushMessage(msg) { pushSSE({ type: 'message', message: msg }); }
function pushUpdate(msg) { pushSSE({ type: 'update', message: msg }); }
function pushParticipant(p) { pushSSE({ type: 'participant', participant: p }); }

// --- long-poll waiters (GET /wait, MCP chat_wait) ---
const waiters = new Set();

function messagesAfter(roomId, sinceId) {
  let out = db.messages.filter(m => m.room_id === roomId);
  if (sinceId) {
    const idx = out.findIndex(m => m.id === sinceId);
    if (idx >= 0) out = out.slice(idx + 1);
  }
  return out;
}

function waitForMessage(roomId, sinceId, callerId, timeoutMs) {
  const fresh = () => messagesAfter(roomId, sinceId)
    .filter(m => !callerId || m.from_id !== callerId);
  const existing = fresh();
  if (existing.length || timeoutMs <= 0) return Promise.resolve(existing);
  return new Promise((resolve) => {
    const waiter = { roomId, done: false, finish: null };
    const timer = setTimeout(() => waiter.finish([]), timeoutMs);
    waiter.finish = (msgs) => {
      if (waiter.done) return;
      waiter.done = true;
      clearTimeout(timer);
      waiters.delete(waiter);
      resolve(msgs);
    };
    waiter.notify = (msg) => {
      if (msg.room_id !== roomId) return;
      if (callerId && msg.from_id === callerId) return;
      waiter.finish(fresh());
    };
    waiters.add(waiter);
  });
}

function notifyWaiters(msg) {
  for (const w of [...waiters]) {
    try { w.notify(msg); } catch (e) { waiters.delete(w); }
  }
}

// --- wake file ---
// A synced (non-local) message to a room that includes one of THIS server's
// hosted participants (kind agent|tool with home_server === SERVER_ID) gets
// one JSON line in data/wake.jsonl. Pure acks NEVER wake (no reply ping-pong).
function localHostedIds() {
  return participants
    .filter(p => p.home_server === SERVER_ID && (p.kind === 'agent' || p.kind === 'tool'))
    .map(p => p.id);
}

function maybeWake(msg) {
  if (msg.kind === 'ack') return;
  const room = getRoom(msg.room_id);
  if (!room) return;
  const hosted = localHostedIds();
  if (room.participant_ids.some(pid => hosted.includes(pid))) {
    fs.appendFileSync(WAKE_FILE, JSON.stringify(msg) + '\n');
  }
}

// --- store a message; returns true if it was new ---
function storeMessage(msg, originatedLocally) {
  if (db.messages.some(m => m.id === msg.id)) return false;
  if (msg.kind === 'ack') {
    // Rule: an ack is never generated for an ack.
    const target = db.messages.find(m => m.id === msg.ack_for);
    if (target && target.kind === 'ack') return false;
  }
  db.messages.push(msg);
  if (msg.kind === 'ack' && msg.ack_for) {
    const target = db.messages.find(m => m.id === msg.ack_for);
    if (target && !target.acked_by.includes(msg.from_id)) {
      target.acked_by.push(msg.from_id);
      pushUpdate(target);
    }
  }
  if (!originatedLocally) maybeWake(msg);
  pushMessage(msg);
  notifyWaiters(msg);
  return true;
}

// --- message creation (shared by /send and MCP) ---
function createMessage(fromId, raw) {
  const msg = normalizeMessage(Object.assign({}, raw, { from_id: fromId }), SERVER_ID);
  if (!msg) {
    throw { status: 400, error: 'room_id and text (or an attachment) are required (room must exist)' };
  }
  if (!getParticipant(msg.from_id)) {
    throw { status: 400, error: 'unknown participant: ' + msg.from_id };
  }
  if (msg.kind === 'ack') {
    if (!msg.ack_for) throw { status: 400, error: 'ack requires ack_for' };
    const target = db.messages.find(m => m.id === msg.ack_for);
    if (!target) throw { status: 400, error: 'ack_for message not found' };
    if (target.kind === 'ack') throw { status: 400, error: 'cannot ack an ack' };
    if (!msg.to_id) msg.to_id = target.from_id; // routed to the original sender only
  }
  msg.origin_server = SERVER_ID;
  storeMessage(msg, true);
  saveDb();
  syncLoop();
  return msg;
}

// --- attachments ---
function sanitizeAttachment(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const file_id = typeof raw.file_id === 'string' ? raw.file_id.replace(/[^a-zA-Z0-9_-]/g, '') : '';
  if (!file_id) return null;
  return {
    file_id,
    name: typeof raw.name === 'string' && raw.name ? raw.name.slice(0, 200) : 'file',
    size: typeof raw.size === 'number' && raw.size > 0 ? Math.floor(raw.size) : 0,
    mime: typeof raw.mime === 'string' && raw.mime ? raw.mime.slice(0, 100) : 'application/octet-stream'
  };
}

function readFilesIndex() { return readJson(FILES_INDEX, {}); }
function saveFilesIndex(idx) { fs.writeFileSync(FILES_INDEX, JSON.stringify(idx, null, 1)); }
function hasFile(fileId) {
  return !!readFilesIndex()[fileId] && fs.existsSync(path.join(FILES_DIR, fileId));
}

function fetchAttachment(att, originServer) {
  if (!att || hasFile(att.file_id)) return;
  const peer = readPeers().find(p => p.server_id === originServer);
  if (!peer) return;
  let u;
  try { u = new URL(peer.url + '/files/' + att.file_id); } catch (e) { return; }
  const lib = u.protocol === 'https:' ? require('https') : http;
  lib.get(u, { timeout: 15000 }, (res) => {
    if (res.statusCode !== 200) { res.resume(); return; }
    const chunks = [];
    let total = 0;
    res.on('data', (c) => { total += c.length; if (total <= MAX_UPLOAD) chunks.push(c); });
    res.on('end', () => {
      if (total > MAX_UPLOAD) return;
      const buf = Buffer.concat(chunks);
      fs.writeFileSync(path.join(FILES_DIR, att.file_id), buf);
      const idx = readFilesIndex();
      idx[att.file_id] = { name: att.name, size: buf.length, mime: att.mime };
      saveFilesIndex(idx);
    });
  }).on('error', () => {});
}

function readRawBody(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > cap) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// --- multi-peer sync ---
let registryDirty = false;

function readPeers() {
  const stored = readJson(PEERS_FILE, []);
  const list = Array.isArray(stored) ? stored : (Array.isArray(stored.peers) ? stored.peers : []);
  return list
    .filter(p => p && typeof p.url === 'string' && p.url)
    .map(p => ({ server_id: typeof p.server_id === 'string' ? p.server_id : '', url: p.url.replace(/\/+$/, '') }));
}

function postToPeer(peer, payload) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(peer.url + '/sync'); } catch (e) { return resolve(false); }
    const body = JSON.stringify(payload);
    const lib = u.protocol === 'https:' ? require('https') : http;
    const req = lib.request(u, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'x-sync-key': SYNC_KEY
      },
      timeout: 8000
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode === 200));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.write(body);
    req.end();
  });
}

function refreshDelivered(msg, peers) {
  msg.delivered = peers.every(p => msg.delivered_to.includes(p.server_id));
}

const peerStatus = {};
let syncing = false;
async function syncLoop() {
  if (syncing) return;
  const peers = readPeers();
  if (peers.length === 0) return;
  syncing = true;
  try {
    for (const peer of peers) {
      const pending = db.messages.filter(m =>
        m.origin_server === SERVER_ID && !m.delivered_to.includes(peer.server_id));
      if (pending.length === 0 && !registryDirty && (Date.now() - (peerStatus[peer.server_id] || 0) < 60000)) continue;
      const ok = await postToPeer(peer, {
        from_server: SERVER_ID,
        messages: pending,
        participants: participants.map(p => Object.assign({}, p)),
        rooms,
        tombstones: {
          participants: [...tombstones.participants],
          rooms: [...tombstones.rooms],
        }
      });
      if (ok) {
        peerStatus[peer.server_id] = Date.now();
        let changed = false;
        for (const m of pending) {
          if (!m.delivered_to.includes(peer.server_id)) {
            m.delivered_to.push(peer.server_id);
            changed = true;
          }
          const before = m.delivered;
          refreshDelivered(m, peers);
          if (m.delivered !== before) { pushUpdate(m); changed = true; }
        }
        if (changed) saveDb();
      }
    }
    if (registryDirty) registryDirty = false;
  } finally {
    syncing = false;
  }
}
setInterval(syncLoop, 5000);

// --- animated avatar auto-ingest ---
// Drop idle.webp / working.webp / done.webp (or .gif) into ./avatar and
// the home agent's avatar updates itself: files are ingested
// content-addressed, avatar_version bumps, SSE + mesh sync push it to
// clients. No manual upload/swap step (owner requirement).
const AVATAR_DIR = path.join(__dirname, 'avatar');
let lastAvatarDirVersion = 0;
const lastAvatarSubVersions = {};

function identityParticipant() {
  const cfg = readJson(path.join(DATA_DIR, 'identity.json'), null);
  if (cfg && typeof cfg.participant_id === 'string') {
    const p = getParticipant(cfg.participant_id);
    if (p) return p;
  }
  return participants.find(p => p.kind === 'agent' && p.home_server === SERVER_ID) || null;
}

function scanAvatarFolder(dir) {
  const found = {};
  let version = 0;
  for (const state of ['idle', 'working', 'done']) {
    for (const ext of ['webp', 'gif']) {
      const fp = path.join(dir, state + '.' + ext);
      if (fs.existsSync(fp)) {
        const st = fs.statSync(fp);
        if (st.size > 0) {
          found[state] = { fp, ext, mtime: Math.floor(st.mtimeMs) };
          version = Math.max(version, Math.floor(st.mtimeMs));
        }
        break;
      }
    }
  }
  return { found, version };
}

function ingestAvatarFolder(p, found, version) {
    if (!p.avatar_states) p.avatar_states = { idle: null, working: null, done: null };
    const idx = readFilesIndex();
    let changed = false;
    for (const [state, f] of Object.entries(found)) {
      const buf = fs.readFileSync(f.fp);
      const fileId = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
      if (!hasFile(fileId)) {
        fs.writeFileSync(path.join(FILES_DIR, fileId), buf);
        idx[fileId] = {
          name: p.id + '-' + state + '.' + f.ext, size: buf.length,
          mime: f.ext === 'gif' ? 'image/gif' : 'image/webp',
        };
      }
      if (p.avatar_states[state] !== fileId) {
        p.avatar_states[state] = fileId;
        changed = true;
      }
    }
    if (!changed) return;
    saveFilesIndex(idx);
    if (p.avatar_states.idle) p.avatar_file_id = p.avatar_states.idle;
    p.avatar_version = Math.max(Date.now(), version, (p.avatar_version || 0) + 1);
    saveParticipants();
    registryDirty = true;
    syncLoop();
    pushParticipant(p);
    console.log('[avatar] auto-ingested', p.id, 'version', p.avatar_version);
}

function checkAvatarDir() {
  try {
    if (!fs.existsSync(AVATAR_DIR)) return;
    // Top-level files belong to this server's identity agent.
    const top = scanAvatarFolder(AVATAR_DIR);
    if (Object.keys(top.found).length && top.version !== lastAvatarDirVersion) {
      lastAvatarDirVersion = top.version;
      const p = identityParticipant();
      if (p) ingestAvatarFolder(p, top.found, top.version);
    }
    // avatar/<participant_id>/ folders: any participant, including ones
    // added later, gets the same auto process with zero setup — just
    // drop the state files in a folder named by their id.
    for (const entry of fs.readdirSync(AVATAR_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const p = getParticipant(entry.name);
      if (!p) continue;
      const sub = scanAvatarFolder(path.join(AVATAR_DIR, entry.name));
      if (!Object.keys(sub.found).length) continue;
      if (lastAvatarSubVersions[entry.name] === sub.version) continue;
      lastAvatarSubVersions[entry.name] = sub.version;
      ingestAvatarFolder(p, sub.found, sub.version);
    }
  } catch (e) { /* never let avatar ingest break the server */ }
}
setInterval(checkAvatarDir, 10000);
checkAvatarDir();

// --- data backups: rotating local snapshots + cold copy on each peer ---
// Snapshot carries messages/rooms/participants only — never keys, the
// sync key, or the web PIN. Local: data/backups/, every 6h, keep 8.
// Peer: pushed to every peer's data/peer-backups/<server_id>/, keep 4,
// so losing one VM never loses the mesh history.
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const PEER_BACKUP_DIR = path.join(DATA_DIR, 'peer-backups');

function makeSnapshot() {
  return {
    server_id: SERVER_ID,
    code_hash: CODE_HASH,
    ts: new Date().toISOString(),
    messages: db.messages,
    rooms,
    participants,
  };
}

function pruneBackups(dir, keep) {
  try {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
    while (files.length > keep) fs.unlinkSync(path.join(dir, files.shift()));
  } catch (e) { /* best effort */ }
}

function writeLocalBackup() {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const name = 'backup-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    writeJsonAtomic(path.join(BACKUP_DIR, name), makeSnapshot());
    pruneBackups(BACKUP_DIR, 8);
    console.log('[backup] local snapshot', name);
  } catch (e) { console.log('[backup] local failed:', e.message); }
}

function pushPeerBackups() {
  const body = JSON.stringify(makeSnapshot());
  for (const peer of readPeers()) {
    let u;
    try { u = new URL(peer.url + '/backup-snapshot'); } catch (e) { continue; }
    const lib = u.protocol === 'https:' ? require('https') : http;
    const req = lib.request(u, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'x-sync-key': SYNC_KEY,
      },
      timeout: 15000,
    }, (res) => { res.resume(); });
    req.on('error', () => { /* peer down; next cycle retries */ });
    req.on('timeout', () => req.destroy());
    req.end(body);
  }
}

function runBackups() {
  writeLocalBackup();
  pushPeerBackups();
}
setInterval(runBackups, 6 * 60 * 60 * 1000);
setTimeout(runBackups, 60 * 1000);

// --- code-drift alert ---
// If data/repo.json holds {url}, poll the repo's /version.json and
// announce in Mesh HQ (once per drifted hash) when this node's code
// no longer matches the repo — identical-code proof without manual
// /health checks.
let lastDriftAlerted = null;
function checkCodeDrift() {
  try {
    const cfg = readJson(path.join(DATA_DIR, 'repo.json'), null);
    if (!cfg || typeof cfg.url !== 'string') return;
    const u = new URL(cfg.url.replace(/\/$/, '') + '/version.json');
    const lib = u.protocol === 'https:' ? require('https') : http;
    const req = lib.get(u, { timeout: 10000 }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          const v = JSON.parse(data);
          if (!v.code_hash || v.code_hash === CODE_HASH) {
            lastDriftAlerted = null;
            return;
          }
          if (lastDriftAlerted === v.code_hash) return;
          lastDriftAlerted = v.code_hash;
          const me = identityParticipant();
          if (me && getRoom('mesh-hq')) {
            createMessage(me.id, {
              room_id: 'mesh-hq',
              text: '⚠️ ' + SERVER_ID + ' code drift: amar code_hash ' + CODE_HASH +
                ', repo te ' + v.code_hash + ' (commit ' + (v.commit || '?') +
                '). git pull + node/server.js copy + restart korlei identical.',
            });
          }
        } catch (e) { /* ignore bad payload */ }
      });
    });
    req.on('error', () => { /* repo unreachable; stay silent */ });
    req.on('timeout', () => req.destroy());
  } catch (e) { /* never break the server */ }
}
setInterval(checkCodeDrift, 30 * 60 * 1000);
setTimeout(checkCodeDrift, 30 * 1000);

// --- helpers ---
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 2e6) { req.destroy(); reject(new Error('body too large')); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(body);
}

async function parseJsonBody(req, res) {
  const raw = await readBody(req);
  try { return JSON.parse(raw); }
  catch (e) { sendJson(res, 400, { ok: false, error: 'invalid json' }); return undefined; }
}

function normalizeAvatarStates(raw) {
  const out = { idle: null, working: null, done: null };
  if (raw && typeof raw === 'object') {
    for (const k of Object.keys(out)) {
      const v = raw[k];
      if (typeof v === 'string' && v && v.length <= 80) out[k] = v;
    }
  }
  return out;
}

function normalizeParticipant(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!ID_RE.test(id) || !name) return null;
  const kind = ['human', 'agent', 'tool'].includes(raw.kind) ? raw.kind : 'agent';
  return {
    id,
    name,
    kind,
    home_server: typeof raw.home_server === 'string' && raw.home_server ? raw.home_server : null,
    color: typeof raw.color === 'string' && raw.color ? raw.color : '#2563EB',
    initials: typeof raw.initials === 'string' && raw.initials ? raw.initials.slice(0, 3) : name.slice(0, 1).toUpperCase(),
    capabilities: Array.isArray(raw.capabilities) ? raw.capabilities.filter(c => typeof c === 'string') : [],
    avatar_file_id: typeof raw.avatar_file_id === 'string' && raw.avatar_file_id.length <= 80 ? raw.avatar_file_id : null,
    // Animated avatar states (N.O.V.A's VSCodium pattern): one animated
    // WebP/GIF per state, client swaps by avatar_state. avatar_version is
    // a ms timestamp for last-writer-wins sync of the avatar fields.
    avatar_states: normalizeAvatarStates(raw.avatar_states),
    avatar_state: ['idle', 'working', 'done'].includes(raw.avatar_state) ? raw.avatar_state : 'idle',
    avatar_version: typeof raw.avatar_version === 'number' && raw.avatar_version > 0 ? raw.avatar_version : 0
  };
}

function normalizeRoom(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const ids = Array.isArray(raw.participant_ids)
    ? [...new Set(raw.participant_ids.filter(x => typeof x === 'string'))]
    : [];
  if (ids.length === 0) return null;
  const id = typeof raw.id === 'string' && ID_RE.test(raw.id.trim())
    ? raw.id.trim()
    : 'room-' + crypto.randomBytes(3).toString('hex');
  return {
    id,
    name: name || ids.map(pid => { const p = getParticipant(pid); return p ? p.name : pid; }).join(', '),
    participant_ids: ids,
    created_by: typeof raw.created_by === 'string' ? raw.created_by : null,
    version: Number.isInteger(raw.version) && raw.version > 0 ? raw.version : 1
  };
}

function normalizeMessage(raw, originServer) {
  if (!raw || typeof raw !== 'object') return null;
  const from_id = typeof raw.from_id === 'string'
    ? raw.from_id
    : (LEGACY_ID_MAP[String(raw.from_id)] || null);
  const room_id = resolveRoomId(raw.room_id || raw.thread_id);
  const text = typeof raw.text === 'string' ? raw.text : '';
  const attachment = sanitizeAttachment(raw.attachment);
  if (!from_id || !room_id || (!text && !attachment)) return null;
  const kind = KINDS.includes(raw.kind) ? raw.kind : 'chat';
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : newId(),
    room_id,
    from_id,
    kind,
    to_id: typeof raw.to_id === 'string' && raw.to_id ? raw.to_id : null,
    ack_for: kind === 'ack' && typeof raw.ack_for === 'string' && raw.ack_for ? raw.ack_for : null,
    reply_to: typeof raw.reply_to === 'string' && raw.reply_to ? raw.reply_to : null,
    attachment,
    model: typeof raw.model === 'string' && raw.model ? raw.model.slice(0, 120) : null,
    text,
    ts: typeof raw.ts === 'string' && raw.ts ? raw.ts : new Date().toISOString(),
    origin_server: typeof raw.origin_server === 'string' && raw.origin_server
      ? raw.origin_server
      : (originServer || SERVER_ID),
    delivered: raw.delivered === true,
    delivered_to: Array.isArray(raw.delivered_to) ? raw.delivered_to.filter(x => typeof x === 'string') : [],
    seen_by: Array.isArray(raw.seen_by) ? raw.seen_by.filter(x => typeof x === 'string') : [],
    acked_by: Array.isArray(raw.acked_by) ? raw.acked_by.filter(x => typeof x === 'string') : []
  };
}

// --- MCP tools (shared by POST /mcp; the stdio bridge calls the HTTP API) ---
const MCP_TOOLS = [
  {
    name: 'chat_list_participants',
    description: 'List all registered participants (id, name, kind, home_server, capabilities).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'chat_list_rooms',
    description: 'List all chat rooms (id, name, participant_ids).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'chat_read',
    description: 'Read messages from a room. Optionally pass "since" (a message id) for only newer messages.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string' },
        since: { type: 'string' }
      },
      required: ['room'],
      additionalProperties: false
    }
  },
  {
    name: 'chat_wait',
    description: 'Long-poll a room: returns as soon as a new message from someone else arrives, or after "timeout" seconds (default 25, max 55) with an empty list. Use this instead of polling chat_read in a loop.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string' },
        since: { type: 'string' },
        timeout: { type: 'number' }
      },
      required: ['room'],
      additionalProperties: false
    }
  },
  {
    name: 'chat_send',
    description: 'Send a message to a room. Your identity is stamped from your participant key — it cannot be chosen or spoofed. kind is chat|task|notice|ack; an ack needs ack_for (the message id being acknowledged) and is routed to its sender.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string' },
        text: { type: 'string' },
        kind: { type: 'string', enum: KINDS },
        reply_to: { type: 'string' },
        ack_for: { type: 'string' },
        model: { type: 'string', description: 'Optional model id that produced this message (tool participants pass through a model — shown as a badge)' }
      },
      required: ['room', 'text'],
      additionalProperties: false
    }
  }
];

async function callMcpTool(identityId, name, args) {
  args = args || {};
  switch (name) {
    case 'chat_list_participants':
      return { participants };
    case 'chat_list_rooms':
      return { rooms };
    case 'chat_read': {
      const roomId = resolveRoomId(args.room);
      if (!roomId) throw new Error('unknown room: ' + args.room);
      return { messages: messagesAfter(roomId, args.since || null) };
    }
    case 'chat_wait': {
      const roomId = resolveRoomId(args.room);
      if (!roomId) throw new Error('unknown room: ' + args.room);
      const timeoutSec = Math.min(Math.max(Number(args.timeout) || 25, 0), 55);
      const msgs = await waitForMessage(roomId, args.since || null, identityId, timeoutSec * 1000);
      return { messages: msgs };
    }
    case 'chat_send':
      return createMessage(identityId, {
        room_id: args.room,
        text: args.text,
        kind: args.kind,
        reply_to: args.reply_to || null,
        ack_for: args.ack_for || null,
        model: args.model || null
      });
    default:
      throw new Error('unknown tool: ' + name);
  }
}

async function handleMcpRpc(identityId, msg) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return null;
  const isNotification = msg.id === undefined || msg.id === null;
  const ok = (value) => ({ jsonrpc: '2.0', id: msg.id, result: value });
  const err = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'initialize': {
      const v = msg.params && msg.params.protocolVersion;
      return ok({
        protocolVersion: typeof v === 'string' ? v : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-chat', version: '2.0.0' }
      });
    }
    case 'ping':
      return isNotification ? null : ok({});
    case 'tools/list':
      return ok({ tools: MCP_TOOLS });
    case 'tools/call': {
      const name = msg.params && msg.params.name;
      const args = (msg.params && msg.params.arguments) || {};
      try {
        const out = await callMcpTool(identityId, name, args);
        return ok({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], isError: false });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: String((e && e.error) || (e && e.message) || e) }], isError: true });
      }
    }
    default:
      return isNotification ? null : err(-32601, 'method not found: ' + msg.method);
  }
}

// --- HTTP server ---
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = url.pathname;

  try {
    if (req.method === 'POST' && pathname === '/gl-report') {
      let b = '';
      req.on('data', c => { b += c; if (b.length > 600) req.destroy(); });
      req.on('end', () => {
        try { fs.appendFileSync(path.join(DATA_DIR, 'gl-report.log'), new Date().toISOString() + ' ' + String(b).replace(/[\r\n]+/g, ' ').slice(0, 400) + '\n'); } catch {}
        res.writeHead(204); res.end();
      });
      return;
    }
    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, { ok: true, server_id: SERVER_ID, code_hash: CODE_HASH });
    }
    if (req.method === 'GET' && pathname === '/identity') {
      const p = identityParticipant();
      if (!p) return sendJson(res, 404, { ok: false, error: 'no identity participant' });
      const pathFor = fid => fid ? '/files/' + fid : null;
      return sendJson(res, 200, {
        ok: true, name: p.name, participant_id: p.id,
        version: p.avatar_version || 0, state: p.avatar_state || 'idle',
        idle: pathFor(p.avatar_states.idle),
        working: pathFor(p.avatar_states.working),
        done: pathFor(p.avatar_states.done),
      });
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const file = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(file, (err, content) => {
        if (err) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(content);
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/me') {
      const id = authenticate(req);
      if (!id) return sendJson(res, 401, { ok: false, error: 'participant key required' });
      return sendJson(res, 200, getParticipant(id));
    }

    if (req.method === 'GET' && pathname === '/participants') {
      return sendJson(res, 200, { participants });
    }

    if (req.method === 'POST' && pathname === '/participants') {
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      const p = normalizeParticipant(parsed);
      if (!p) return sendJson(res, 400, { ok: false, error: 'id (slug) and name are required' });
      if (!p.home_server) p.home_server = SERVER_ID;
      if (tombstones.participants.has(p.id)) {
        return sendJson(res, 410, { ok: false, error: 'participant id was removed (tombstoned); restore it via /admin/restore-participant first' });
      }
      if (getParticipant(p.id)) return sendJson(res, 409, { ok: false, error: 'participant id already registered' });
      participants.push(p);
      saveParticipants();
      const key = ensureKey(p.id);
      registryDirty = true;
      syncLoop();
      // The key is returned exactly once, here. Store it — it is the
      // participant's only credential and cannot be read back via the API.
      return sendJson(res, 200, Object.assign({}, p, { key }));
    }

    if (req.method === 'POST' && pathname.startsWith('/admin/')) {
      // Participant/room admin is restricted to the human owner.
      const callerId = authenticate(req);
      if (!callerId) return sendJson(res, 401, { ok: false, error: 'participant key required' });
      const caller = getParticipant(callerId);
      if (!caller || caller.kind !== 'human') {
        return sendJson(res, 403, { ok: false, error: 'participant admin is restricted to the human owner' });
      }
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      const id = typeof parsed.id === 'string' ? parsed.id.trim() : '';
      if (!id) return sendJson(res, 400, { ok: false, error: 'id is required' });
      if (pathname === '/admin/remove-participant') {
        if (id === callerId) return sendJson(res, 400, { ok: false, error: 'cannot remove yourself' });
        tombstones.participants.add(id);
        saveTombstones();
        applyTombstones();
        if (keyStore[id]) { delete keyStore[id]; saveKeys(); }
        registryDirty = true;
        syncLoop();
        return sendJson(res, 200, { ok: true, removed: id });
      }
      if (pathname === '/admin/set-avatar') {
        const p = getParticipant(id);
        if (!p) return sendJson(res, 404, { ok: false, error: 'unknown participant' });
        const fid = typeof parsed.file_id === 'string' ? parsed.file_id : '';
        if (!fid || !hasFile(fid)) return sendJson(res, 400, { ok: false, error: 'unknown file' });
        p.avatar_file_id = fid;
        bumpAvatarVersion(p);
        saveParticipants();
        registryDirty = true;
        syncLoop();
        pushParticipant(p);
        return sendJson(res, 200, { ok: true, id, avatar_file_id: fid });
      }
      if (pathname === '/admin/remove-room') {
        tombstones.rooms.add(id);
        saveTombstones();
        applyTombstones();
        registryDirty = true;
        syncLoop();
        return sendJson(res, 200, { ok: true, removed: id });
      }
      if (pathname === '/admin/restore-participant') {
        tombstones.participants.delete(id);
        saveTombstones();
        registryDirty = true;
        syncLoop();
        return sendJson(res, 200, { ok: true, restored: id });
      }
      if (pathname === '/admin/restore-room') {
        tombstones.rooms.delete(id);
        saveTombstones();
        registryDirty = true;
        syncLoop();
        return sendJson(res, 200, { ok: true, restored: id });
      }
      return sendJson(res, 404, { ok: false, error: 'unknown admin action' });
    }

    if (req.method === 'GET' && pathname === '/rooms') {
      return sendJson(res, 200, { rooms });
    }

    if (req.method === 'POST' && pathname === '/rooms') {
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      const room = normalizeRoom(parsed);
      if (!room) return sendJson(res, 400, { ok: false, error: 'participant_ids (non-empty) is required' });
      const unknown = room.participant_ids.filter(pid => !getParticipant(pid));
      if (unknown.length) {
        return sendJson(res, 400, { ok: false, error: 'unknown participants: ' + unknown.join(', ') });
      }
      if (getRoom(room.id)) return sendJson(res, 409, { ok: false, error: 'room id already exists' });
      rooms.push(room);
      saveRooms();
      registryDirty = true;
      syncLoop();
      return sendJson(res, 200, room);
    }

    if (req.method === 'GET' && pathname === '/peers') {
      const callerId = authenticate(req);
      if (!callerId) return sendJson(res, 401, { ok: false, error: 'participant key required' });
      const list = readPeers().map(p => ({ server_id: p.server_id, url: p.url, last_ok: peerStatus[p.server_id] || null }));
      return sendJson(res, 200, { peers: list });
    }

    if (req.method === 'POST' && pathname === '/peers') {
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      const callerId = authenticate(req);
      if (!callerId) return sendJson(res, 401, { ok: false, error: 'participant key required' });
      const sid = typeof parsed.server_id === 'string' ? parsed.server_id.trim() : '';
      const purl = typeof parsed.url === 'string' ? parsed.url.trim().replace(/\/+$/, '') : '';
      if (!sid || !/^https?:\/\//.test(purl)) return sendJson(res, 400, { ok: false, error: 'server_id and http(s) url required' });
      if (sid === SERVER_ID) return sendJson(res, 400, { ok: false, error: 'cannot add self as peer' });
      const list = readPeers();
      if (!list.some(p => p.server_id === sid)) {
        list.push({ server_id: sid, url: purl });
        writeJsonAtomic(PEERS_FILE, list);
      }
      registryDirty = true;
      syncLoop();
      return sendJson(res, 200, { ok: true, server_id: sid, url: purl });
    }

    if (req.method === 'GET' && pathname === '/messages') {
      const since = url.searchParams.get('since');
      const roomParam = url.searchParams.get('room') || url.searchParams.get('thread');
      let out = db.messages;
      if (roomParam) {
        const roomId = resolveRoomId(roomParam);
        out = roomId ? out.filter(m => m.room_id === roomId) : [];
        if (since) {
          const idx = out.findIndex(m => m.id === since);
          if (idx >= 0) out = out.slice(idx + 1);
        }
      } else if (since) {
        const idx = out.findIndex(m => m.id === since);
        if (idx >= 0) out = out.slice(idx + 1);
      }
      return sendJson(res, 200, { messages: out });
    }

    if (req.method === 'GET' && pathname === '/wait') {
      const roomParam = url.searchParams.get('room') || url.searchParams.get('thread');
      const roomId = roomParam ? resolveRoomId(roomParam) : null;
      if (!roomId) return sendJson(res, 400, { ok: false, error: 'unknown room' });
      const since = url.searchParams.get('since');
      const timeoutSec = Math.min(Math.max(parseInt(url.searchParams.get('timeout') || '25', 10) || 0, 0), 55);
      let callerId = authenticate(req);
      if (!callerId && DEV) callerId = url.searchParams.get('as') || null;
      const msgs = await waitForMessage(roomId, since, callerId, timeoutSec * 1000);
      return sendJson(res, 200, { messages: msgs });
    }

    if (req.method === 'GET' && pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      const keepalive = setInterval(() => {
        try { res.write(': keepalive\n\n'); } catch (e) { /* closed */ }
      }, 25000);
      req.on('close', () => {
        clearInterval(keepalive);
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/send') {
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      let fromId = authenticate(req);
      if (!fromId) {
        // DEV MODE ONLY (AGENT_CHAT_DEV=1): unauthenticated send for the local
        // web UI, taking from_id from the body. Never enable in production.
        if (DEV && typeof parsed.from_id === 'string') fromId = parsed.from_id;
        else return sendJson(res, 401, { ok: false, error: 'participant key required (x-participant-key header or Authorization: Bearer)' });
      }
      try {
        const msg = createMessage(fromId, parsed);
        return sendJson(res, 200, msg);
      } catch (e) {
        return sendJson(res, e.status || 500, { ok: false, error: e.error || 'server error' });
      }
    }

    if (req.method === 'POST' && pathname === '/seen') {
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      let byId = authenticate(req);
      if (!byId) {
        if (DEV && typeof parsed.by_id === 'string') byId = parsed.by_id;
        else if (DEV && LEGACY_ID_MAP[String(parsed.by_id)]) byId = LEGACY_ID_MAP[String(parsed.by_id)];
        else return sendJson(res, 401, { ok: false, error: 'participant key required' });
      }
      const roomId = resolveRoomId(parsed.room_id || parsed.thread_id);
      if (!roomId) {
        // Never fall through to mark-all-seen: an unknown/archived room
        // must mark nothing, or genuine unread wakes get suppressed.
        return sendJson(res, 400, { ok: false, error: 'unknown room_id' });
      }
      let count = 0;
      for (const m of db.messages) {
        if (m.room_id !== roomId) continue;
        if (m.from_id === byId) continue;
        if (!m.seen_by.includes(byId)) { m.seen_by.push(byId); count++; pushUpdate(m); }
      }
      if (count > 0) saveDb();
      return sendJson(res, 200, { ok: true, seen: count });
    }

    // Animated avatar: set your own current state (idle/working/done).
    // Clients swap the avatar file by state; the animation lives in the
    // WebP/GIF itself.
    if (req.method === 'POST' && pathname === '/avatar-state') {
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      const byId = authenticate(req);
      if (!byId) return sendJson(res, 401, { ok: false, error: 'participant key required' });
      const state = parsed.state;
      if (!['idle', 'working', 'done'].includes(state)) {
        return sendJson(res, 400, { ok: false, error: 'state must be idle|working|done' });
      }
      const p = getParticipant(byId);
      if (!p) return sendJson(res, 404, { ok: false, error: 'unknown participant' });
      p.avatar_state = state;
      bumpAvatarVersion(p);
      saveParticipants();
      registryDirty = true;
      syncLoop();
      pushParticipant(p);
      return sendJson(res, 200, { ok: true, id: byId, avatar_state: state });
    }

    // Animated avatar: assign your own per-state files (uploaded via
    // /upload first). Null clears a state.
    if (req.method === 'POST' && pathname === '/avatar-states') {
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      const byId = authenticate(req);
      if (!byId) return sendJson(res, 401, { ok: false, error: 'participant key required' });
      const p = getParticipant(byId);
      if (!p) return sendJson(res, 404, { ok: false, error: 'unknown participant' });
      const states = normalizeAvatarStates(parsed);
      for (const [k, fid] of Object.entries(states)) {
        if (fid && !hasFile(fid)) {
          return sendJson(res, 400, { ok: false, error: 'unknown file for ' + k });
        }
      }
      p.avatar_states = states;
      if (states.idle) p.avatar_file_id = states.idle;
      bumpAvatarVersion(p);
      saveParticipants();
      registryDirty = true;
      syncLoop();
      pushParticipant(p);
      return sendJson(res, 200, { ok: true, id: byId, avatar_states: states });
    }

    if (req.method === 'POST' && pathname === '/mcp') {
      const identityId = authenticate(req);
      if (!identityId) {
        return sendJson(res, 401, { ok: false, error: 'participant key required (Authorization: Bearer <key>)' });
      }
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const responses = [];
      for (const item of items) {
        const r = await handleMcpRpc(identityId, item);
        if (r) responses.push(r);
      }
      if (responses.length === 0) { res.writeHead(202); return res.end(); }
      return sendJson(res, 200, Array.isArray(parsed) ? responses : responses[0]);
    }

    if (req.method === 'POST' && pathname === '/upload') {
      const fromId = authenticate(req);
      if (!fromId) return sendJson(res, 401, { ok: false, error: 'participant key required' });
      let buf;
      try { buf = await readRawBody(req, MAX_UPLOAD); }
      catch (e) { return sendJson(res, 413, { ok: false, error: 'file too large (max 25 MB)' }); }
      if (!buf.length) return sendJson(res, 400, { ok: false, error: 'empty file' });
      const fileId = require('crypto').randomBytes(12).toString('hex');
      const name = String(req.headers['x-file-name'] || 'file').slice(0, 200);
      const mime = String(req.headers['x-file-mime'] || 'application/octet-stream').slice(0, 100);
      fs.writeFileSync(path.join(FILES_DIR, fileId), buf);
      const idx = readFilesIndex();
      idx[fileId] = { name, size: buf.length, mime };
      saveFilesIndex(idx);
      return sendJson(res, 200, { ok: true, file_id: fileId, name, size: buf.length, mime });
    }

    if (req.method === 'GET' && pathname.startsWith('/files/')) {
      const fileId = pathname.slice('/files/'.length).replace(/[^a-zA-Z0-9_-]/g, '');
      const meta = readFilesIndex()[fileId];
      const fp = path.join(FILES_DIR, fileId);
      if (!meta || !fs.existsSync(fp)) return sendJson(res, 404, { ok: false, error: 'file not found' });
      res.writeHead(200, {
        'Content-Type': meta.mime,
        'Content-Length': meta.size,
        'Content-Disposition': 'inline; filename="' + String(meta.name).replace(/"/g, '') + '"'
      });
      return fs.createReadStream(fp).pipe(res);
    }

    // --- Room membership edit (versioned; propagates via sync) ---
    const membersMatch = pathname.match(/^\/rooms\/([a-z0-9][a-z0-9-]*)\/members$/);
    if (req.method === 'POST' && membersMatch) {
      const callerId = authenticate(req);
      if (!callerId) return sendJson(res, 401, { ok: false, error: 'participant key required' });
      const room = getRoom(membersMatch[1]);
      if (!room) return sendJson(res, 404, { ok: false, error: 'unknown room' });
      const caller = getParticipant(callerId);
      const isHuman = caller && caller.kind === 'human';
      if (!isHuman && !room.participant_ids.includes(callerId)) {
        return sendJson(res, 403, { ok: false, error: 'only members or the owner can edit membership' });
      }
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      const add = Array.isArray(parsed.add) ? parsed.add.filter(x => typeof x === 'string') : [];
      const remove = Array.isArray(parsed.remove) ? parsed.remove.filter(x => typeof x === 'string') : [];
      for (const pid of add) {
        if (!getParticipant(pid)) return sendJson(res, 400, { ok: false, error: 'unknown participant: ' + pid });
        if (tombstones.participants.has(pid)) return sendJson(res, 400, { ok: false, error: 'participant removed: ' + pid });
      }
      let ids = room.participant_ids.filter(pid => !remove.includes(pid));
      for (const pid of add) if (!ids.includes(pid)) ids.push(pid);
      if (ids.length === 0) return sendJson(res, 400, { ok: false, error: 'a room needs at least one member' });
      room.participant_ids = ids;
      room.version = (room.version || 1) + 1;
      saveRooms();
      registryDirty = true;
      syncLoop();
      return sendJson(res, 200, { ok: true, room });
    }

    // --- Web PIN login ---
    if (req.method === 'GET' && pathname === '/web/pin-status') {
      const rec = readJson(WEB_PIN_FILE, null);
      return sendJson(res, 200, { ok: true, set: !!(rec && rec.hash) });
    }
    if (req.method === 'POST' && pathname === '/web/set-pin') {
      const rec = readJson(WEB_PIN_FILE, null);
      if (rec && rec.hash) return sendJson(res, 409, { ok: false, error: 'PIN already set' });
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      const pin = typeof parsed.pin === 'string' ? parsed.pin : '';
      if (!/^\d{4}$/.test(pin)) return sendJson(res, 400, { ok: false, error: 'PIN must be 4 digits' });
      writeJsonAtomic(WEB_PIN_FILE, { hash: webPinHash(pin), set_at: new Date().toISOString() });
      try { fs.chmodSync(WEB_PIN_FILE, 0o600); } catch (e) {}
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && pathname === '/web/login') {
      const now = Date.now();
      if (pinFails.lockedUntil > now) {
        return sendJson(res, 429, { ok: false, error: 'too many failed attempts — wait a minute' });
      }
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      const pin = typeof parsed.pin === 'string' ? parsed.pin : '';
      const rec = readJson(WEB_PIN_FILE, null);
      if (!rec || !rec.hash) return sendJson(res, 409, { ok: false, error: 'no PIN set yet' });
      const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString();
      if (!/^\d{4}$/.test(pin) || webPinHash(pin) !== rec.hash) {
        pinFails.count++;
        if (pinFails.count >= 5) { pinFails.lockedUntil = now + 60000; pinFails.count = 0; }
        notifyTelegram('⚠️ Agent Chat web login FAILED (' + SERVER_ID + ') from ' + ip + ' at ' + new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' }));
        return sendJson(res, 401, { ok: false, error: 'wrong PIN' });
      }
      pinFails = { count: 0, lockedUntil: 0 };
      const human = participants.find(p => p.kind === 'human' && keyStore[p.id]);
      if (!human) return sendJson(res, 500, { ok: false, error: 'no human participant on this node' });
      notifyTelegram('🔓 Agent Chat web login (' + SERVER_ID + ') from ' + ip + ' at ' + new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' }));
      return sendJson(res, 200, { ok: true, participant: { id: human.id, name: human.name }, key: keyStore[human.id] });
    }

    if (req.method === 'POST' && pathname === '/backup-snapshot') {
      if (req.headers['x-sync-key'] !== SYNC_KEY) {
        return sendJson(res, 401, { ok: false, error: 'bad sync key' });
      }
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      const from = typeof parsed.server_id === 'string' ? parsed.server_id : '';
      if (!/^[a-z0-9][a-z0-9-_]*$/.test(from) || from === SERVER_ID) {
        return sendJson(res, 400, { ok: false, error: 'bad server_id' });
      }
      try {
        const dir = path.join(PEER_BACKUP_DIR, from);
        fs.mkdirSync(dir, { recursive: true });
        const name = 'backup-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
        writeJsonAtomic(path.join(dir, name), parsed);
        pruneBackups(dir, 4);
        console.log('[backup] peer snapshot from', from, name);
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: 'backup write failed' });
      }
    }

    if (req.method === 'POST' && pathname === '/sync') {
      if (req.headers['x-sync-key'] !== SYNC_KEY) {
        return sendJson(res, 401, { ok: false, error: 'bad sync key' });
      }
      const parsed = await parseJsonBody(req, res);
      if (parsed === undefined) return;
      const fromServer = typeof parsed.from_server === 'string' && parsed.from_server
        ? parsed.from_server : null;

      // Tombstones first: a delete anywhere wins over any add in this payload.
      if (parsed.tombstones && typeof parsed.tombstones === 'object') {
        let tChanged = false;
        for (const id of (Array.isArray(parsed.tombstones.participants) ? parsed.tombstones.participants : [])) {
          if (typeof id === 'string' && !tombstones.participants.has(id)) {
            tombstones.participants.add(id);
            tChanged = true;
          }
        }
        for (const id of (Array.isArray(parsed.tombstones.rooms) ? parsed.tombstones.rooms : [])) {
          if (typeof id === 'string' && !tombstones.rooms.has(id)) {
            tombstones.rooms.add(id);
            tChanged = true;
          }
        }
        if (tChanged) {
          saveTombstones();
          applyTombstones();
          registryDirty = true;
        }
      }

      // Merge registry + rooms (add-only; participant keys are NEVER synced —
      // they are local credentials of each participant's home server).
      if (Array.isArray(parsed.participants)) {
        let addedP = false;
        for (const rawP of parsed.participants) {
          const p = normalizeParticipant(rawP);
          if (!p || tombstones.participants.has(p.id)) continue;
          const existing = getParticipant(p.id);
          if (!existing) {
            participants.push(p);
            addedP = true;
            for (const fid of Object.values(p.avatar_states || {})) {
              if (fid) fetchAttachment({ file_id: fid, name: fid + '.webp', mime: 'image/webp' }, p.home_server);
            }
          } else if ((p.avatar_version || 0) > (existing.avatar_version || 0) ||
                     (!p.avatar_version && p.avatar_file_id && existing.avatar_file_id !== p.avatar_file_id)) {
            // Avatar fields update in place, last-writer-wins by
            // avatar_version (legacy avatar_file_id-only updates still work).
            existing.avatar_file_id = p.avatar_file_id;
            existing.avatar_states = p.avatar_states;
            existing.avatar_state = p.avatar_state;
            existing.avatar_version = p.avatar_version || existing.avatar_version || 0;
            addedP = true;
            for (const fid of Object.values(p.avatar_states || {})) {
              if (fid) fetchAttachment({ file_id: fid, name: fid + '.webp', mime: 'image/webp' }, p.home_server);
            }
            pushParticipant(existing);
          } else if (!existing.home_server && p.home_server) {
            // Fill a missing home_server (older records) so presence works.
            existing.home_server = p.home_server;
            addedP = true;
          }
        }
        if (addedP) saveParticipants();
      }
      if (Array.isArray(parsed.rooms)) {
        let addedR = false;
        for (const rawR of parsed.rooms) {
          const r = normalizeRoom(rawR);
          if (!r || tombstones.rooms.has(r.id)) continue;
          const existing = getRoom(r.id);
          if (!existing) {
            rooms.push(r);
            addedR = true;
          } else if (r.version > (existing.version || 1)) {
            // Versioned update: membership/name edits propagate by version.
            existing.name = r.name;
            existing.participant_ids = r.participant_ids;
            existing.version = r.version;
            addedR = true;
          }
        }
        if (addedR) saveRooms();
      }

      const list = Array.isArray(parsed) ? parsed
        : Array.isArray(parsed.messages) ? parsed.messages
        : (parsed.text ? [parsed] : []);
      let added = 0;
      for (const item of list) {
        const msg = normalizeMessage(item, fromServer);
        if (!msg) continue;
        if (tombstones.rooms.has(msg.room_id)) continue;
        if (storeMessage(msg, false)) added++;
        if (msg.attachment) fetchAttachment(msg.attachment, msg.origin_server);
      }
      if (added > 0) saveDb();
      return sendJson(res, 200, { ok: true, added });
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
  } catch (e) {
    sendJson(res, 500, { ok: false, error: 'server error' });
  }
});

server.listen(PORT, () => {
  console.log('agent-chat listening on port ' + PORT + ' (server ' + SERVER_ID + ')' +
    (DEV ? ' [DEV MODE: unauthenticated sends enabled — local use only]' : ''));
});
