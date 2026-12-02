const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const APP_PASSWORD = (process.env.APP_PASSWORD || '123456').trim();
const SESSION_SECRET = (process.env.SESSION_SECRET || `np-secret-${APP_PASSWORD}`).trim();
const MAX_BODY_BYTES = 50 * 1024 * 1024; // Fotoğraf ve kroki ekleri için 50 MB limit

// Railway Volume (/data) bağlıysa oraya, lokalde çalışıyorsa ./data klasörüne yazar
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : path.join(__dirname, 'data'));
const STATE_FILE = path.join(DATA_DIR, 'notpaneli-state.json');
const BACKUP_FILE = path.join(DATA_DIR, 'notpaneli-state.backup.json');
const TMP_FILE = path.join(DATA_DIR, 'notpaneli-state.tmp.json');
const HTML_FILE = path.join(__dirname, 'index.html');

fs.mkdirSync(DATA_DIR, { recursive: true });

if (!process.env.APP_PASSWORD) {
  console.warn('[UYARI] APP_PASSWORD ortam degiskeni tanimli degil! Varsayilan sifre (123456) aktif. Railway Variables kismindan mutlaka degistirin.');
}

// --- Güvenlik & Oturum Yardımcıları ---
const COOKIE_NAME = 'np_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 gün
const loginAttempts = new Map(); // Brute-force koruması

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
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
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
  if (authHeader.startsWith('Bearer ')) {
    if (verifySessionToken(authHeader.slice(7).trim())) return true;
  }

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

// --- Depolama Yardımcıları (Atomik Yazma + Otomatik Yedek) ---
function readState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return null;
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    return JSON.parse(raw);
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

function writeState(data) {
  const prev = readState();
  const nextVersion = ((prev && Number(prev.version)) || 0) + 1;
  const now = Date.now();

  const payload = {
    ...data,
    updatedAt: now,
    version: nextVersion
  };

  const serialized = JSON.stringify(payload);
  fs.writeFileSync(TMP_FILE, serialized, 'utf8');
  if (fs.existsSync(STATE_FILE)) {
    try { fs.copyFileSync(STATE_FILE, BACKUP_FILE); } catch {}
  }
  fs.renameSync(TMP_FILE, STATE_FILE);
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
      // Farklı dinleyici adlarını (onmessage / update / sync / state) tek seferde kapsar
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
    try {
      res.write(': keepalive\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}, 25000);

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
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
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

  // Sağlık kontrolü
  if (method === 'GET' && (pathname === '/health' || pathname === '/api/health')) {
    return sendJson(res, 200, {
      ok: true,
      status: 'up',
      storage: DATA_DIR,
      clients: sseClients.size
    });
  }

  // Oturum durumu
  if (method === 'GET' && (pathname === '/api/auth/status' || pathname === '/api/status')) {
    const authed = isAuthenticated(req, urlObj);
    return sendJson(res, 200, {
      ok: true,
      server: true,
      cloud: true,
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
        res,
        200,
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
      res,
      200,
      { ok: true, authenticated: false, loggedIn: false },
      { 'Set-Cookie': buildCookieHeader(req, '', 0) }
    );
  }

  // Veriyi oku
  if (method === 'GET' && (pathname === '/api/state' || pathname === '/api/data' || pathname === '/api/sync')) {
    if (!isAuthenticated(req, urlObj)) {
      return sendJson(res, 401, { ok: false, error: 'Oturum gerekli' });
    }
    const state = readState();
    if (!state) {
      return sendJson(res, 200, { ok: true, empty: true, updatedAt: 0, version: 0 });
    }
    return sendJson(res, 200, state);
  }

  // Veriyi kaydet ve diğer cihazlara anlık bildir
  if ((method === 'POST' || method === 'PUT') && (pathname === '/api/state' || pathname === '/api/data' || pathname === '/api/sync')) {
    if (!isAuthenticated(req, urlObj)) {
      return sendJson(res, 401, { ok: false, error: 'Oturum gerekli' });
    }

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
    if (!isAuthenticated(req, urlObj)) {
      return sendJson(res, 401, { ok: false, error: 'Oturum gerekli' });
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(`: connected\n\n`);
    sseClients.add(res);

    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  // Arayüz (index.html)
  if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    fs.readFile(HTML_FILE, (err, content) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('index.html bulunamadi');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache'
      });
      res.end(content);
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Bulunamadi');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`NotPaneli Pro ${PORT} portunda calisiyor | Depolama: ${DATA_DIR}`);
});

function shutdown() {
  clearInterval(heartbeatTimer);
  for (const res of sseClients) {
    try { res.end(); } catch {}
  }
  server.close(() => process.exit(0));
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
