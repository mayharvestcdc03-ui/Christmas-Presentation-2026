const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'scoring-data.json');

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Default initial state
const freshState = () => ({
  groups: [1, 2, 3, 4, 5].map(i => ({ id: "g" + i, name: "Group " + i, late: false, verified: false })),
  judges: [1, 2, 3, 4, 5].map(i => ({ id: "j" + i, name: "Judge " + i })),
  evals: {},
  resetAt: 0,
  lastUpdated: new Date().toISOString()
});

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const content = fs.readFileSync(DATA_FILE, 'utf8');
      const parsed = JSON.parse(content);
      const base = freshState();
      return {
        groups: Array.isArray(parsed.groups) && parsed.groups.length > 0 ? parsed.groups : base.groups,
        judges: Array.isArray(parsed.judges) && parsed.judges.length > 0 ? parsed.judges : base.judges,
        evals: parsed.evals && typeof parsed.evals === 'object' && !Array.isArray(parsed.evals) ? parsed.evals : {},
        resetAt: Number(parsed.resetAt) || 0,
        lastUpdated: parsed.lastUpdated || new Date().toISOString()
      };
    }
  } catch (err) {
    console.error('Error reading data file:', err);
  }
  const init = freshState();
  saveData(init);
  return init;
}

function saveData(data) {
  const tempFile = `${DATA_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempFile, DATA_FILE);
    return true;
  } catch (err) {
    console.error('Error writing data file:', err);
    try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch (_) {}
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
      return true;
    } catch (e) {
      console.error('Direct write fallback error:', e);
      return false;
    }
  }
}

// Safe merge with authoritative reset epoch support
function mergeData(serverState, incoming) {
  if (!incoming || typeof incoming !== 'object') return serverState;

  const srvResetAt = Number(serverState.resetAt) || 0;
  const inResetAt = Number(incoming.resetAt) || 0;

  // Stale client guard: reject pre-reset payloads from devices that haven't synced the reset yet
  if (inResetAt < srvResetAt) {
    return serverState;
  }

  // Authoritative reset / replace
  if (incoming.forceReplace === true || inResetAt > srvResetAt) {
    const base = freshState();
    const nextResetAt = Math.max(inResetAt, srvResetAt + 1, Date.now());
    return {
      groups: Array.isArray(incoming.groups) && incoming.groups.length > 0 ? incoming.groups : base.groups,
      judges: Array.isArray(incoming.judges) && incoming.judges.length > 0 ? incoming.judges : base.judges,
      evals: incoming.evals && typeof incoming.evals === 'object' && !Array.isArray(incoming.evals) ? incoming.evals : {},
      resetAt: nextResetAt,
      lastUpdated: new Date().toISOString()
    };
  }

  // Groups
  if (Array.isArray(incoming.groups) && incoming.groups.length > 0) {
    const groupMap = new Map();
    serverState.groups.forEach(g => groupMap.set(g.id, g));
    incoming.groups.forEach(g => {
      const existing = groupMap.get(g.id);
      groupMap.set(g.id, existing ? { ...existing, ...g } : g);
    });
    serverState.groups = Array.from(groupMap.values());
  }

  // Judges
  if (Array.isArray(incoming.judges) && incoming.judges.length > 0) {
    if (incoming.replaceJudges === true) {
      serverState.judges = incoming.judges;
    } else {
      const judgeMap = new Map();
      serverState.judges.forEach(j => judgeMap.set(j.id, j));
      incoming.judges.forEach(j => {
        const existing = judgeMap.get(j.id);
        judgeMap.set(j.id, existing ? { ...existing, ...j } : j);
      });
      serverState.judges = Array.from(judgeMap.values());
    }
  }

  // Evaluations (key: "g1:j1", etc.)
  if (incoming.evals && typeof incoming.evals === 'object') {
    if (!serverState.evals) serverState.evals = {};
    for (const [key, ev] of Object.entries(incoming.evals)) {
      if (!ev || typeof ev !== 'object') continue;
      if (!serverState.evals[key]) {
        serverState.evals[key] = ev;
      } else {
        const existing = serverState.evals[key];
        const inTs = Number(ev.updatedAt) || 0;
        const curTs = Number(existing.updatedAt) || 0;
        if (inTs > curTs) {
          serverState.evals[key] = {
            ...existing,
            ...ev,
            scores: { ...(existing.scores || {}), ...(ev.scores || {}) },
            submitted: !!ev.submitted,
            updatedAt: inTs
          };
        } else if (inTs === curTs && ev.submitted && !existing.submitted) {
          serverState.evals[key] = {
            ...existing,
            ...ev,
            scores: { ...(existing.scores || {}), ...(ev.scores || {}) },
            submitted: true
          };
        }
      }
    }
  }

  serverState.resetAt = srvResetAt;
  serverState.lastUpdated = new Date().toISOString();
  return serverState;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml'
};

const server = http.createServer((req, res) => {
  // CORS headers for multi-device cross-origin support
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  // API Endpoints
  if (pathname === '/api/data' && req.method === 'GET') {
    const data = loadData();
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    });
    res.end(JSON.stringify(data));
    return;
  }

  if (pathname === '/api/sync' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const incoming = JSON.parse(body || '{}');
        const current = loadData();
        const merged = mergeData(current, incoming);
        saveData(merged);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: merged }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Invalid JSON payload' }));
      }
    });
    return;
  }

  if (pathname === '/api/reset' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const current = loadData();
        const resetEpoch = Math.max(Number(payload.resetAt) || 0, (Number(current.resetAt) || 0) + 1, Date.now());
        const nextInput = {
          ...freshState(),
          ...payload,
          forceReplace: true,
          resetAt: resetEpoch
        };
        const nextState = mergeData(current, nextInput);
        saveData(nextState);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: nextState }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Invalid JSON payload' }));
      }
    });
    return;
  }

  // Static File Serving
  let filePath = pathname === '/' ? path.join(__dirname, 'index.html') : path.join(__dirname, pathname);
  
  // Security: prevent directory traversal
  if (!filePath.startsWith(__dirname)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      // Fallback to index.html if file not found
      filePath = path.join(__dirname, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    fs.readFile(filePath, (readErr, content) => {
      if (readErr) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Internal Server Error');
      } else {
        res.writeHead(200, { 'Content-Type': contentType });
        res.end(content);
      }
    });
  });
});

server.listen(PORT, () => {
  console.log(`MHC Christmas Presentation 2026 Server running on port ${PORT}`);
});
