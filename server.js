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
const defaultJudgePasscode = i => String(1001 + i);

function normalizeJudges(rawJudges) {
  if (!Array.isArray(rawJudges) || rawJudges.length === 0) {
    return [1, 2, 3, 4, 5].map(i => ({ id: "j" + i, name: "Judge " + i, passcode: String(1000 + i) }));
  }
  return rawJudges.map((j, i) => {
    const id = (j && j.id) ? String(j.id) : ("j" + (i + 1));
    const name = (j && j.name && String(j.name).trim()) ? String(j.name).trim() : ("Judge " + (i + 1));
    const rawPin = (j && j.passcode !== undefined && j.passcode !== null) ? String(j.passcode).trim() : "";
    return { ...(j && typeof j === 'object' ? j : {}), id, name, passcode: rawPin || defaultJudgePasscode(i) };
  });
}

const freshState = () => ({
  groups: [1, 2, 3, 4, 5].map(i => ({ id: "g" + i, name: "Group " + i, late: false, verified: false })),
  judges: [1, 2, 3, 4, 5].map(i => ({ id: "j" + i, name: "Judge " + i, passcode: String(1000 + i) })),
  evals: {},
  resetAt: 0,
  groupsUpdatedAt: 0,
  judgesUpdatedAt: 0,
  lastUpdated: new Date().toISOString()
});

function stripEditHistory(evObj) {
  if (!evObj || typeof evObj !== 'object') return evObj;
  const copy = { ...evObj, scores: { ...(evObj.scores || {}) } };
  delete copy.editedAt;
  return copy;
}

function cleanEvalsMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === 'object') out[k] = stripEditHistory(v);
  }
  return out;
}

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const content = fs.readFileSync(DATA_FILE, 'utf8');
      const parsed = JSON.parse(content);
      const base = freshState();
      return {
        groups: Array.isArray(parsed.groups) && parsed.groups.length > 0 ? parsed.groups : base.groups,
        judges: normalizeJudges(parsed.judges),
        evals: cleanEvalsMap(parsed.evals),
        resetAt: Number(parsed.resetAt) || 0,
        groupsUpdatedAt: Number(parsed.groupsUpdatedAt) || 0,
        judgesUpdatedAt: Number(parsed.judgesUpdatedAt) || 0,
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
      judges: normalizeJudges(incoming.judges),
      evals: cleanEvalsMap(incoming.evals),
      resetAt: nextResetAt,
      groupsUpdatedAt: Number(incoming.groupsUpdatedAt) || nextResetAt,
      judgesUpdatedAt: Number(incoming.judgesUpdatedAt) || nextResetAt,
      lastUpdated: new Date().toISOString()
    };
  }

  // Groups
  const srvGAt = Number(serverState.groupsUpdatedAt) || 0;
  const inGAt = Number(incoming.groupsUpdatedAt) || 0;
  if (Array.isArray(incoming.groups) && incoming.groups.length > 0) {
    if (inGAt > srvGAt) {
      serverState.groups = incoming.groups;
      serverState.groupsUpdatedAt = inGAt;
    } else if (inGAt === srvGAt) {
      const groupMap = new Map();
      serverState.groups.forEach(g => groupMap.set(g.id, g));
      incoming.groups.forEach(g => {
        const existing = groupMap.get(g.id);
        groupMap.set(g.id, existing ? { ...existing, ...g } : g);
      });
      serverState.groups = Array.from(groupMap.values());
    }
  }

  // Judges
  const srvJAt = Number(serverState.judgesUpdatedAt) || 0;
  const inJAt = Number(incoming.judgesUpdatedAt) || 0;
  if (Array.isArray(incoming.judges) && incoming.judges.length > 0) {
    if (incoming.replaceJudges === true || inJAt > srvJAt) {
      serverState.judges = normalizeJudges(incoming.judges);
      serverState.judgesUpdatedAt = Math.max(inJAt, srvJAt);
    } else if (inJAt === srvJAt) {
      const judgeMap = new Map();
      normalizeJudges(serverState.judges).forEach(j => judgeMap.set(j.id, j));
      incoming.judges.forEach(j => {
        if (!j || !j.id) return;
        const existing = judgeMap.get(j.id);
        const rawPin = (j.passcode !== undefined && j.passcode !== null) ? String(j.passcode).trim() : "";
        const merged = existing
          ? { ...existing, ...j, passcode: rawPin || existing.passcode }
          : j;
        judgeMap.set(j.id, merged);
      });
      serverState.judges = normalizeJudges(Array.from(judgeMap.values()));
    }
  }
  serverState.judges = normalizeJudges(serverState.judges);

  // Evaluations (key: "g1:j1", etc.)
  serverState.evals = cleanEvalsMap(serverState.evals);
  if (incoming.evals && typeof incoming.evals === 'object') {
    for (const [key, rawEv] of Object.entries(incoming.evals)) {
      if (!rawEv || typeof rawEv !== 'object') continue;
      const ev = stripEditHistory(rawEv);
      if (!serverState.evals[key]) {
        serverState.evals[key] = ev;
      } else {
        const existing = serverState.evals[key];
        const inTs = Number(ev.updatedAt) || 0;
        const curTs = Number(existing.updatedAt) || 0;
        if (inTs > curTs) {
          serverState.evals[key] = stripEditHistory({
            ...existing,
            ...ev,
            scores: { ...(existing.scores || {}), ...(ev.scores || {}) },
            submitted: !!ev.submitted,
            updatedAt: inTs
          });
        } else if (inTs === curTs && ev.submitted && !existing.submitted) {
          serverState.evals[key] = stripEditHistory({
            ...existing,
            ...ev,
            scores: { ...(existing.scores || {}), ...(ev.scores || {}) },
            submitted: true
          });
        }
      }
    }
  }

  serverState.resetAt = srvResetAt;
  serverState.groupsUpdatedAt = Number(serverState.groupsUpdatedAt) || 0;
  serverState.judgesUpdatedAt = Number(serverState.judgesUpdatedAt) || 0;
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
