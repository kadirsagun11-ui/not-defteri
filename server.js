const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

let webpush = null;
try {
  webpush = require('web-push');
} catch {
  console.warn('[UYARI] web-push paketi yuklu degil. package.json icinde web-push oldugundan emin olun.');
}

const PORT = Number(process.env.PORT) || 3000;
const APP_PASSWORD = (process.env.APP_PASSWORD || '123456').trim();
const SESSION_SECRET = (process.env.SESSION_SECRET || `np-secret-${APP_PASSWORD}`).trim();
const VAPID_SUBJECT = (process.env.VAPID_SUBJECT || 'mailto:admin@notpaneli.app').trim();
const MAX_BODY_BYTES = 50 * 1024 * 1024;

// Kalıcı depolama (/data Railway Volume)
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : path.join(__dirname, 'data'));
const STATE_FILE = path.join(DATA_DIR, 'notpaneli-state.json');
const BACKUP_FILE = path.join(DATA_DIR, 'notpaneli-state.backup.json');
const TMP_FILE = path.join(DATA_DIR, 'notpaneli-state.tmp.json');
const VAPID_FILE = path.join(DATA_DIR, 'vapid.json');
const SUBS_FILE = path.join(DATA_DIR, 'push-subscriptions.json');
const TRACKER_FILE = path.join(DATA_DIR, 'alarm-tracker.json');
const HTML_FILE = path.join(__dirname, 'index.html');

fs.mkdirSync(DATA_DIR, { recursive: true });

// --- PWA PNG İkon Üretici (Harici paket olmadan gerçek 192px & 512px PNG) ---
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function generateAppIconPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const cx = size / 2;
  const cy = size / 2;
  const rOuter = size * 0.36;
  const rInner = size * 0.265;
  const rDiamond = size * 0.175;
  const rCenter = size * 0.045;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const dx = x - cx + 0.5;
      const dy = y - cy + 0.5;
      const dist = Math.hypot(dx, dy);
      const manhattan = Math.abs(dx) + Math.abs(dy);

      let r = 11, g = 17, b = 32; // #0b1120 koyu arka plan
      if (dist <= rOuter && dist >= rInner) {
        r = 245; g = 158; b = 11; // #f59e0b amber halka
      } else if (manhattan <= rDiamond && dist >= rCenter) {
        r = 245; g = 158; b = 11; // Pusula elması
      } else if (dist < rCenter) {
        r = 11; g = 17; b = 32;
      }

      const idx = rowStart + 1 + x * 4;
      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
      raw[idx + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

const ICON_192 = generateAppIconPng(192);
const ICON_512 = generateAppIconPng(512);

// --- VAPID & Web Push Kurulumu (Otomatik Üret + /data'ya Sakla) ---
let vapidKeys = null;
let pushEnabled = false;

function initWebPush() {
  if (!webpush) return;
  try {
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
      vapidKeys = {
        publicKey: process.env.VAPID_PUBLIC_KEY.trim(),
        privateKey: process.env.VAPID_PRIVATE_KEY.trim()
      };
    } else if (fs.existsSync(VAPID_FILE)) {
      vapidKeys = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
    } else {
      vapidKeys = webpush.generateVAPIDKeys();
      fs.writeFileSync(VAPID_FILE, JSON.stringify(vapidKeys, null, 2), 'utf8');
      console.log('[PUSH] Yeni VAPID anahtarlari uretildi ve kalici diske kaydedildi.');
    }
    webpush.setVapidDetails(VAPID_SUBJECT, vapidKeys.publicKey, vapidKeys.privateKey);
    pushEnabled = true;
  } catch (err) {
    console.error('[PUSH] VAPID baslatma hatasi:', err.message);
  }
}

initWebPush();

function readJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonFile(filePath, data) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

let subscriptions = readJsonFile(SUBS_FILE, []);
let alarmTracker = readJsonFile(TRACKER_FILE, {});

// --- Güvenlik & Oturum ---
const COOKIE_NAME = 'np_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const loginAttempts = new Map();

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest();
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function createSessionToken() {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + SESSION_TTL_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (!safeEqual(sig, expected)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof data.exp === 'number' && data.exp > Date.now();
  } catch {
    return false;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const result = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try { result[key] = decodeURIComponent(val); } catch { result[key] = val; }
  }
  return result;
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
  const rec = loginAttempts.get(ip);
  if (!rec) return false;
  if (Date.now() > rec.resetAt) {
    loginAttempts.delete(ip);
    return false;
  }
  return rec.count >= 10;
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip);
  if (!rec || now > rec.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
  } else {
    rec.count += 1;
  }
}

function isAuthenticated(req, urlObj) {
  const cookies = parseCookies(req);
  if (verifySessionToken(cookies[COOKIE_NAME])) return true;
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ') && verifySessionToken(authHeader.slice(7).trim())) return true;
  const queryToken = urlObj.searchParams.get('token');
  if (queryToken && verifySessionToken(queryToken)) return true;
  return false;
}

function buildCookieHeader(req, token, maxAgeSec) {
  const isHttps = req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAgeSec}`
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

// --- Depolama (Atomik Yazma + Yedek) ---
function readState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return null;
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (err) {
    console.error('State okuma hatasi, yedek deneniyor:', err.message);
    try {
      if (fs.existsSync(BACKUP_FILE)) {
        return JSON.parse(fs.readFileSync(BACKUP_FILE, 'utf8'));
      }
    } catch {}
    return null;
  }
}

let cachedState = readState();

function writeState(data) {
  const prev = cachedState || readState();
  const nextVersion = ((prev && Number(prev.version)) || 0) + 1;
  const now = Date.now();
  const payload = { ...data, updatedAt: now, version: nextVersion };

  fs.writeFileSync(TMP_FILE, JSON.stringify(payload), 'utf8');
  if (fs.existsSync(STATE_FILE)) {
    try { fs.copyFileSync(STATE_FILE, BACKUP_FILE); } catch {}
  }
  fs.renameSync(TMP_FILE, STATE_FILE);
  cachedState = payload;
  return { updatedAt: now, version: nextVersion };
}

// --- SSE Canlı Senkronizasyon ---
const sseClients = new Set();

function broadcastSync(meta) {
  const msg = JSON.stringify({
    type: 'state_updated',
    updatedAt: meta.updatedAt,
    version: meta.version,
    clientId: meta.clientId || null
  });
  for (const res of sseClients) {
    try {
      res.write(`data: ${msg}\n\n`);
      res.write(`event: update\ndata: ${msg}\n\n`);
      res.write(`event: sync\ndata: ${msg}\n\n`);
      res.write(`event: state\ndata: ${msg}\n\n`);
    } catch {
      sseClients.delete(res);
    }
  }
}

const heartbeatTimer = setInterval(() => {
  for (const res of sseClients) {
    try { res.write(': keepalive\n\n'); } catch { sseClients.delete(res); }
  }
}, 25000);

// --- Web Push Gönderici & 7/24 Arka Plan Alarm Motoru ---
async function sendPushToAll(payloadObj) {
  if (!pushEnabled || !subscriptions.length) {
    return { sent: 0, failed: 0, total: subscriptions.length };
  }
  const payload = JSON.stringify(payloadObj);
  let sent = 0;
  let failed = 0;
  const alive = [];
  let changed = false;

  await Promise.all(subscriptions.map(async (item) => {
    const sub = item.subscription || item;
    try {
      await webpush.sendNotification(sub, payload, {
        TTL: 3600,
        urgency: 'high'
      });
      sent++;
      alive.push(item);
    } catch (err) {
      failed++;
      const status = err && err.statusCode;
      if (status === 404 || status === 410) {
        changed = true; // Süresi dolmuş cihaz kaydını temizle
      } else {
        alive.push(item);
        console.error('[PUSH] Gonderim hatasi:', status || err.message);
      }
    }
  }));

  if (changed) {
    subscriptions = alive;
    writeJsonFile(SUBS_FILE, subscriptions);
  }
  return { sent, failed, total: subscriptions.length };
}

function parseAlarmMs(note) {
  if (!note) return 0;
  if (typeof note.alarmAt === 'number' && Number.isFinite(note.alarmAt) && note.alarmAt > 1e12) {
    return note.alarmAt;
  }
  if (typeof note.alarm === 'string' && note.alarm.trim()) {
    const s = note.alarm.trim();
    const hasTz = /[zZ]|[+-]\d{2}:?\d{2}$/.test(s);
    const iso = hasTz ? s : `${s.length === 16 ? s + ':00' : s}+03:00`;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function formatIstanbulLocalInput(ms) {
  const d = new Date(ms + 3 * 60 * 60 * 1000); // UTC+3 (Türkiye)
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function extractNoteSummary(note) {
  if (Array.isArray(note.blocks)) {
    for (const b of note.blocks) {
      if (b.type === 'text' && b.content && b.content.trim()) {
        return b.content.trim().slice(0, 140);
      }
    }
  }
  return 'NotPaneli hatırlatma saati geldi!';
}

let checkingAlarms = false;

async function checkAlarms() {
  if (checkingAlarms || !pushEnabled || !subscriptions.length) return;
  const state = cachedState;
  if (!state || !Array.isArray(state.notes)) return;

  checkingAlarms = true;
  const now = Date.now();
  let trackerChanged = false;

  try {
    for (const note of state.notes) {
      if (!note || note.done || note.completed || note.alarmFired === 'dismissed') continue;

      const alarmMs = parseAlarmMs(note);
      if (!alarmMs || alarmMs > now) continue;

      // 6 saatten eski unutulmuş alarmları durduk yere tetikleme
      if (now - alarmMs > 6 * 60 * 60 * 1000) continue;

      const key = `${note.id}:${alarmMs}`;
      const rec = alarmTracker[key] || { firedCount: 0, lastSentAt: 0, dismissed: false };
      if (rec.dismissed) continue;

      const repeatEnabled = note.alarmRepeat !== false;
      const shouldFireFirst = rec.firedCount === 0;
      const shouldRepeat = repeatEnabled && rec.firedCount > 0 && rec.firedCount < 5 && (now - rec.lastSentAt >= 2 * 60 * 1000);

      if (shouldFireFirst || shouldRepeat) {
        const prefix = rec.firedCount === 0 ? '⏰ ALARM: ' : `🔔 TEKRAR (${rec.firedCount + 1}): `;
        const title = `${prefix}${note.title || 'İsimsiz Not'}`;
        const body = extractNoteSummary(note);

        await sendPushToAll({
          title,
          body,
          noteId: note.id,
          alarmAt: alarmMs,
          tag: `notpaneli-alarm-${note.id}`,
          url: `/?note=${encodeURIComponent(note.id)}`
        });

        alarmTracker[key] = {
          firedCount: rec.firedCount + 1,
          lastSentAt: now,
          dismissed: false
        };
        trackerChanged = true;
        console.log(`[ALARM] Push gonderildi -> ${title}`);
      }
    }

    // 7 günden eski takip kayıtlarını temizle
    for (const k of Object.keys(alarmTracker)) {
      const r = alarmTracker[k];
      if (r.lastSentAt && now - r.lastSentAt > 7 * 24 * 60 * 60 * 1000) {
        delete alarmTracker[k];
        trackerChanged = true;
      }
    }

    if (trackerChanged) {
      writeJsonFile(TRACKER_FILE, alarmTracker);
    }
  } catch (err) {
    console.error('[ALARM] Kontrol hatasi:', err.message);
  } finally {
    checkingAlarms = false;
  }
}

const alarmTimer = setInterval(checkAlarms, 15000);

// --- Manifest & Service Worker (Sunucudan Doğrudan Sunulur) ---
const MANIFEST_JSON = JSON.stringify({
  name: 'NotPaneli Pro — Teknik & Saha Paneli',
  short_name: 'NotPaneli',
  description: 'Mühendislik, saha notları, hesaplama motoru ve arka plan alarm sistemi',
  start_url: '/?source=pwa',
  scope: '/',
  display: 'standalone',
  orientation: 'portrait-primary',
  background_color: '#0b1120',
  theme_color: '#0b1120',
  lang: 'tr',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }
  ]
}, null, 2);

const SW_JS = `
const CACHE_NAME = 'notpaneli-pro-v3';
const SHELL_URLS = ['/', '/manifest.webmanifest', '/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_URLS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.pathname.startsWith('/api/')) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put('/', copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match('/'))
    );
  }
});

self.addEventListener('push', (event) => {
  let data = { title: '⏰ NotPaneli Alarm', body: 'Planlı hatırlatmanızın zamanı geldi!' };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    if (event.data) data.body = event.data.text();
  }

  const options = {
    body: data.body,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: data.tag || 'notpaneli-alarm',
    renotify: true,
    requireInteraction: true,
    vibrate: [400, 150, 400, 150, 600, 200, 600],
    data: {
      url: data.url || '/',
      noteId: data.noteId || null,
      alarmAt: data.alarmAt || null
    },
    actions: [
      { action: 'open', title: 'Notu Aç' },
      { action: 'snooze', title: '+5 dk Ertele' },
      { action: 'dismiss', title: 'Sustur' }
    ]
  };

  event.waitUntil(self.registration.showNotification(data.title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const info = event.notification.data || {};

  if (event.action === 'dismiss' && info.noteId) {
    event.waitUntil(
      fetch('/api/push/dismiss', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ noteId: info.noteId, alarmAt: info.alarmAt, action: 'dismiss' })
      }).catch(() => {})
    );
    return;
  }

  if (event.action === 'snooze' && info.noteId) {
    event.waitUntil(
      fetch('/api/push/dismiss', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ noteId: info.noteId, alarmAt: info.alarmAt, action: 'snooze', snoozeMin: 5 })
      }).catch(() => {})
    );
    return;
  }

  const targetUrl = info.url || '/';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) return client.focus();
      }
      if (clients.openWindow) return clients.openWindow(targetUrl);
    })
  );
});
`;

// --- HTTP Yardımcıları ---
function sendJson(res, statusCode, obj, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        const err = new Error('Dosya boyutu cok buyuk (maks 50 MB)');
        err.statusCode = 413;
        return reject(err);
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch {
        const err = new Error('Gecersiz JSON verisi');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

// --- Ana Sunucu ---
const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;
  const method = req.method;

  // PWA Statik Dosyaları
  if (method === 'GET' && (pathname === '/manifest.webmanifest' || pathname === '/manifest.json')) {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(MANIFEST_JSON);
  }
  if (method === 'GET' && pathname === '/sw.js') {
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Service-Worker-Allowed': '/'
    });
    return res.end(SW_JS);
  }
  if (method === 'GET' && (pathname === '/icon-192.png' || pathname === '/apple-touch-icon.png')) {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    return res.end(ICON_192);
  }
  if (method === 'GET' && pathname === '/icon-512.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    return res.end(ICON_512);
  }

  // Sağlık Kontrolü
  if (method === 'GET' && (pathname === '/health' || pathname === '/api/health')) {
    return sendJson(res, 200, {
      ok: true,
      status: 'up',
      storage: DATA_DIR,
      pushEnabled,
      pushDevices: subscriptions.length,
      clients: sseClients.size
    });
  }

  // Oturum Durumu
  if (method === 'GET' && (pathname === '/api/auth/status' || pathname === '/api/status')) {
    const authed = isAuthenticated(req, urlObj);
    return sendJson(res, 200, {
      ok: true,
      server: true,
      cloud: true,
      pushEnabled,
      authenticated: authed,
      loggedIn: authed,
      authRequired: true,
      passwordRequired: true,
      hasData: fs.existsSync(STATE_FILE)
    });
  }

  // Giriş
  if (method === 'POST' && (pathname === '/api/auth/login' || pathname === '/api/login')) {
    const ip = getClientIp(req);
    if (isRateLimited(ip)) {
      return sendJson(res, 429, { ok: false, error: 'Cok fazla hatali deneme. 15 dakika sonra tekrar deneyin.' });
    }
    try {
      const body = await readJsonBody(req);
      const inputPass = String(body.password ?? body.pass ?? body.pin ?? '').trim();
      if (!inputPass || !safeEqual(inputPass, APP_PASSWORD)) {
        recordFailedLogin(ip);
        return sendJson(res, 401, { ok: false, error: 'Hatali sifre' });
      }
      loginAttempts.delete(ip);
      const token = createSessionToken();
      return sendJson(
        res, 200,
        { ok: true, success: true, authenticated: true, loggedIn: true, token },
        { 'Set-Cookie': buildCookieHeader(req, token, Math.floor(SESSION_TTL_MS / 1000)) }
      );
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
    }
  }

  // Çıkış
  if (method === 'POST' && (pathname === '/api/auth/logout' || pathname === '/api/logout')) {
    return sendJson(
      res, 200,
      { ok: true, authenticated: false, loggedIn: false },
      { 'Set-Cookie': buildCookieHeader(req, '', 0) }
    );
  }

  // --- Web Push API ---
  if (method === 'GET' && ['/api/push/public-key', '/api/push/vapid-public-key', '/api/push/vapid', '/api/push/key', '/api/push/status'].includes(pathname)) {
    if (!isAuthenticated(req, urlObj)) return sendJson(res, 401, { ok: false, error: 'Oturum gerekli' });
    return sendJson(res, 200, {
      ok: true,
      enabled: pushEnabled,
      publicKey: vapidKeys ? vapidKeys.publicKey : null,
      vapidPublicKey: vapidKeys ? vapidKeys.publicKey : null,
      deviceCount: subscriptions.length,
      subscribedCount: subscriptions.length
    });
  }

  if (method === 'POST' && pathname === '/api/push/subscribe') {
    if (!isAuthenticated(req, urlObj)) return sendJson(res, 401, { ok: false, error: 'Oturum gerekli' });
    try {
      const body = await readJsonBody(req);
      const sub = body.subscription || body;
      if (!sub || !sub.endpoint || !sub.keys) {
        return sendJson(res, 400, { ok: false, error: 'Gecersiz push abonelik verisi' });
      }
      subscriptions = subscriptions.filter((s) => (s.subscription || s).endpoint !== sub.endpoint);
      subscriptions.push({
        subscription: sub,
        device: body.device || req.headers['user-agent'] || 'Cihaz',
        createdAt: Date.now()
      });
      writeJsonFile(SUBS_FILE, subscriptions);
      return sendJson(res, 200, { ok: true, subscribed: true, deviceCount: subscriptions.length });
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/push/unsubscribe') {
    if (!isAuthenticated(req, urlObj)) return sendJson(res, 401, { ok: false, error: 'Oturum gerekli' });
    try {
      const body = await readJsonBody(req);
      const endpoint = body.endpoint || (body.subscription && body.subscription.endpoint);
      if (endpoint) {
        subscriptions = subscriptions.filter((s) => (s.subscription || s).endpoint !== endpoint);
        writeJsonFile(SUBS_FILE, subscriptions);
      }
      return sendJson(res, 200, { ok: true, subscribed: false, deviceCount: subscriptions.length });
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/push/test') {
    if (!isAuthenticated(req, urlObj)) return sendJson(res, 401, { ok: false, error: 'Oturum gerekli' });
    if (!pushEnabled) return sendJson(res, 503, { ok: false, error: 'Sunucuda web-push aktif degil' });
    try {
      const body = await readJsonBody(req);
      const delaySec = Math.min(60, Math.max(0, Number(body.delaySec ?? body.delay ?? 0) || 0));
      const delayMs = body.delayMs ? Math.min(60000, Math.max(0, Number(body.delayMs))) : delaySec * 1000;
      const payload = {
        title: body.title || '⏰ NotPaneli Arka Plan Test Alarmı',
        body: body.body || 'Harika! Ekran kilitliyken ve uygulama kapalıyken bildirim başarıyla ulaştı.',
        tag: `notpaneli-test-${Date.now()}`,
        url: '/'
      };

      if (delayMs > 0) {
        setTimeout(() => { sendPushToAll(payload).catch(() => {}); }, delayMs);
        return sendJson(res, 200, { ok: true, scheduled: true, delayMs, deviceCount: subscriptions.length });
      }
      const result = await sendPushToAll(payload);
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && (pathname === '/api/push/dismiss' || pathname === '/api/push/snooze')) {
    if (!isAuthenticated(req, urlObj)) return sendJson(res, 401, { ok: false, error: 'Oturum gerekli' });
    try {
      const body = await readJsonBody(req);
      const noteId = body.noteId || body.id;
      const action = pathname.endsWith('/snooze') ? 'snooze' : (body.action || 'dismiss');
      const snoozeMin = Math.max(1, Number(body.snoozeMin) || 5);

      if (noteId) {
        // İlgili notun tüm eski alarm kayıtlarını sustur
        for (const k of Object.keys(alarmTracker)) {
          if (k.startsWith(`${noteId}:`)) {
            alarmTracker[k].dismissed = true;
          }
        }
        if (body.alarmAt) {
          alarmTracker[`${noteId}:${body.alarmAt}`] = { firedCount: 99, lastSentAt: Date.now(), dismissed: true };
        }
        writeJsonFile(TRACKER_FILE, alarmTracker);

        // Erteleme istendiyse notun alarm saatini güncelle ve tüm cihazlara yay
        if (action === 'snooze' && cachedState && Array.isArray(cachedState.notes)) {
          const note = cachedState.notes.find((n) => n.id === noteId);
          if (note) {
            const nextMs = Date.now() + snoozeMin * 60 * 1000;
            note.alarmAt = nextMs;
            note.alarm = formatIstanbulLocalInput(nextMs);
            const meta = writeState(cachedState);
            broadcastSync({ ...meta, clientId: 'server-snooze' });
          }
        }
      }
      return sendJson(res, 200, { ok: true, action });
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
    }
  }

  // --- State Okuma & Yazma ---
  if (method === 'GET' && ['/api/state', '/api/data', '/api/sync'].includes(pathname)) {
    if (!isAuthenticated(req, urlObj)) return sendJson(res, 401, { ok: false, error: 'Oturum gerekli' });
    const state = cachedState || readState();
    if (!state) return sendJson(res, 200, { ok: true, empty: true, updatedAt: 0, version: 0 });
    return sendJson(res, 200, state);
  }

  if ((method === 'POST' || method === 'PUT') && ['/api/state', '/api/data', '/api/sync'].includes(pathname)) {
    if (!isAuthenticated(req, urlObj)) return sendJson(res, 401, { ok: false, error: 'Oturum gerekli' });
    try {
      const body = await readJsonBody(req);
      const clientId = req.headers['x-client-id'] || body.clientId || null;
      const meta = writeState(body);
      broadcastSync({ ...meta, clientId });
      return sendJson(res, 200, { ok: true, saved: true, ...meta });
    } catch (err) {
      console.error('State yazma hatasi:', err);
      return sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Kayit hatasi' });
    }
  }

  // SSE Canlı Akış
  if (method === 'GET' && (pathname === '/api/events' || pathname === '/api/stream')) {
    if (!isAuthenticated(req, urlObj)) return sendJson(res, 401, { ok: false, error: 'Oturum gerekli' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(': connected\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // Arayüz (index.html)
  if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    fs.readFile(HTML_FILE, (err, content) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('index.html bulunamadi');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(content);
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Bulunamadi');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`NotPaneli Pro v3 ${PORT} portunda calisiyor | Depolama: ${DATA_DIR} | Web Push: ${pushEnabled ? 'AKTIF' : 'PASIF'}`);
});

function shutdown() {
  clearInterval(heartbeatTimer);
  clearInterval(alarmTimer);
  for (const res of sseClients) {
    try { res.end(); } catch {}
  }
  server.close(() => process.exit(0));
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
