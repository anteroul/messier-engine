// The editor bridge's HTTP side for `messier mcp` (docs/design/editor-bridge.md): listens on 127.0.0.1, announces the
// port and a token in the project's .messier/bridge.json, and lets the editor that has the folder open connect.
// Calls go to the editor as Server-Sent Events (GET /events); its answers come back by POST. What this returns is the
// EditorLink that ToolRouter (src/cli/bridge.ts) routes calls through.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const BRIDGE_FILE = '.messier/bridge.json';
const PROTOCOL = 2;
const MAX_BODY = 32 * 1024 * 1024;
/** A whole project with its assets. */
const MAX_SNAPSHOT = 1024 * 1024 * 1024;
/** Keeps the event stream from looking idle to proxies and the browser. */
const PING_MS = 15_000;

/**
 * Starts the bridge for `dir` (null: no folder, so editors only pair by hand). `log` reports attaches and detaches (stderr: stdout carries the MCP protocol).
 * Returns { link, port, token, close }.
 */
export async function startBridge({ dir, version, log = () => {} }) {
  let token = randomBytes(16).toString('hex');
  const file = dir === null ? null : join(dir, BRIDGE_FILE);
  /** The open event stream: { res, tab, ping }. */
  let stream = null;
  /** The attached editor's state (only once its stream is open). */
  let editor = null;
  const pending = new Map();
  let nextId = 1;

  const dropPending = (reason) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      pending.delete(id);
    }
  };
  const settle = (id, output, error) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    if (typeof error === 'string') p.reject(new Error(error));
    else p.resolve(output);
  };
  const send = (message) => stream?.res.write(`data: ${JSON.stringify(message)}\n\n`);
  const detach = (reason) => {
    if (!stream) return;
    clearInterval(stream.ping);
    const had = editor;
    stream = null;
    editor = null;
    dropPending(reason);
    if (had) log(`editor detached (${reason})`);
  };

  const server = createServer((req, res) => {
    // Any page may call; only one that knows the token (from the project folder) gets anywhere.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const given = req.method === 'GET' ? url.searchParams.get('token') : (req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (!sameToken(given ?? '', token)) return void res.writeHead(401).end();

    if (req.method === 'GET' && url.pathname === '/events') {
      // The newest tab wins: the old one is told so and let go.
      if (stream) {
        send({ type: 'bye', reason: 'Another editor tab connected to messier mcp' });
        stream.res.end();
        detach('another tab took over');
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(': messier bridge\n\n');
      const mine = { res, tab: url.searchParams.get('tab') ?? '', ping: setInterval(() => res.write(': ping\n\n'), PING_MS) };
      stream = mine;
      req.on('close', () => {
        if (stream === mine) detach('the editor closed the connection');
      });
      return;
    }
    if (req.method !== 'POST') return void res.writeHead(404).end();
    if (url.pathname === '/snapshot') {
      readBody(req, MAX_SNAPSHOT)
        .then((data) => {
          settle(Number(url.searchParams.get('id')), { text: '', data: new Uint8Array(data), hash: url.searchParams.get('hash') ?? '' });
          res.writeHead(204).end();
        })
        .catch(() => res.writeHead(400).end());
      return;
    }
    readJSON(req)
      .then((body) => {
        if (url.pathname === '/state') {
          if (!stream || body?.tab !== stream.tab) return res.writeHead(409).end();
          if (body.protocol !== PROTOCOL) {
            send({ type: 'bye', reason: `messier mcp speaks bridge protocol ${PROTOCOL} (Messier ${version}) and the editor ${body.protocol}: use the same version of both` });
            stream.res.end();
            detach('protocol mismatch');
            return res.writeHead(409).end();
          }
          if (!editor) log(`editor attached: ${body.project}${body.scene ? `, scene ${body.scene.name}` : ''}`);
          editor = body;
          return res.writeHead(204).end();
        }
        if (url.pathname === '/reply') {
          settle(body?.id, body?.output, body?.error);
          return res.writeHead(204).end();
        }
        if (url.pathname === '/bye') {
          if (stream && body?.tab === stream.tab) {
            stream.res.end();
            detach('the user disconnected it');
          }
          return res.writeHead(204).end();
        }
        res.writeHead(404).end();
      })
      .catch(() => res.writeHead(400).end());
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();

  const announce = () => {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ port, token, protocol: PROTOCOL, version, pid: process.pid }, null, 2)}\n`);
  };
  announce();
  const removeFile = () => {
    if (!file) return;
    // Only ours: another server may have announced itself since.
    try {
      if (JSON.parse(readFileSync(file, 'utf8')).token === token) unlinkSync(file);
    } catch {
      // Already gone.
    }
  };
  process.once('exit', removeFile);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => process.exit(128));

  const link = {
    /** The code to pair an editor by hand (readPairingCode in src/agent/bridgeProtocol.ts); `fresh` makes a new one. */
    pair(fresh) {
      if (fresh) {
        token = randomBytes(16).toString('hex');
        if (stream) {
          send({ type: 'bye', reason: 'the pairing code was replaced' });
          stream.res.end();
          detach('the pairing code was replaced');
        }
        announce();
      }
      return `messier-bridge:${port}:${token}`;
    },
    get editor() {
      return editor;
    },
    request(message, timeoutMs = 60_000) {
      if (!stream || !editor) return Promise.reject(new Error('no editor is attached'));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`no answer in ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        send({ ...message, id });
      });
    },
  };
  const close = () => {
    if (stream) {
      stream.res.end();
      detach('the server stopped');
    }
    server.close();
    removeFile();
    process.removeListener('exit', removeFile);
  };
  return { link, port, token, file, close };
}

function sameToken(given, token) {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJSON(req) {
  return JSON.parse((await readBody(req, MAX_BODY)).toString('utf8') || 'null');
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
