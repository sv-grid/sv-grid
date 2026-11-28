// Worker Tracker server. No dependencies: Node 18+ only.
//
//   WORKER_TOKEN=... VIEWER_TOKEN=... node server/server.js
//
// POST /api/locations   (worker key)  stores points sent by the phone app
// GET  /api/locations   (viewer key)  returns stored points, ?days=7 by default
// GET  /*                             serves the viewer page from ../dist
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT ?? 8787)
const WORKER_TOKEN = process.env.WORKER_TOKEN ?? ''
const VIEWER_TOKEN = process.env.VIEWER_TOKEN ?? ''
const DATA_DIR = process.env.DATA_DIR ?? path.join(here, 'data')
const DATA_FILE = path.join(DATA_DIR, 'locations.jsonl')
const DIST = path.join(here, '..', 'dist')
// Points older than this are deleted. Keep only what you need.
const KEEP_DAYS = Number(process.env.KEEP_DAYS ?? 30)

if (WORKER_TOKEN.length < 16 || VIEWER_TOKEN.length < 16 || WORKER_TOKEN === VIEWER_TOKEN) {
  console.error('Set WORKER_TOKEN and VIEWER_TOKEN to two different values of 16+ characters.')
  console.error('Generate one with: node -e "console.log(crypto.randomBytes(24).toString(\'base64url\'))"')
  process.exit(1)
}
fs.mkdirSync(DATA_DIR, { recursive: true })

function tokenMatches(req, expected) {
  const got = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''))
  const want = Buffer.from(expected)
  return got.length === want.length && crypto.timingSafeEqual(got, want)
}

function readPoints() {
  if (!fs.existsSync(DATA_FILE)) return []
  return fs
    .readFileSync(DATA_FILE, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
}

function prune() {
  const cutoff = Date.now() - KEEP_DAYS * 86400000
  const kept = readPoints().filter((p) => p.time >= cutoff)
  fs.writeFileSync(DATA_FILE, kept.map((p) => JSON.stringify(p)).join('\n') + (kept.length ? '\n' : ''))
}

function isPoint(p) {
  return (
    p &&
    Number.isFinite(p.lat) && Math.abs(p.lat) <= 90 &&
    Number.isFinite(p.lng) && Math.abs(p.lng) <= 180 &&
    Number.isFinite(p.time)
  )
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' })
  res.end(type === 'application/json' ? JSON.stringify(body) : body)
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new Error('too large'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '')
  const file = path.normalize(path.join(DIST, rel))
  if (!file.startsWith(DIST + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    if (!fs.existsSync(path.join(DIST, 'index.html'))) {
      return send(res, 500, 'Run "npm run build" first so the viewer page exists.', 'text/plain')
    }
    return send(res, 404, 'Not found', 'text/plain')
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' })
  fs.createReadStream(file).pipe(res)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  try {
    if (url.pathname === '/api/locations' && req.method === 'POST') {
      if (!tokenMatches(req, WORKER_TOKEN)) return send(res, 401, { error: 'bad worker key' })
      const body = JSON.parse(await readBody(req))
      const points = (Array.isArray(body.points) ? body.points : [])
        .filter(isPoint)
        .map((p) => ({
          lat: p.lat,
          lng: p.lng,
          accuracy: Number.isFinite(p.accuracy) ? Math.round(p.accuracy) : null,
          time: p.time,
          receivedAt: Date.now(),
        }))
      if (points.length) fs.appendFileSync(DATA_FILE, points.map((p) => JSON.stringify(p)).join('\n') + '\n')
      return send(res, 200, { stored: points.length })
    }
    if (url.pathname === '/api/locations' && req.method === 'GET') {
      if (!tokenMatches(req, VIEWER_TOKEN)) return send(res, 401, { error: 'bad viewer key' })
      const days = Math.min(Number(url.searchParams.get('days') ?? 7) || 7, KEEP_DAYS)
      const cutoff = Date.now() - days * 86400000
      const points = readPoints()
        .filter((p) => p.time >= cutoff)
        .sort((a, b) => a.time - b.time)
      return send(res, 200, points)
    }
    if (req.method === 'GET') return serveStatic(req, res, url.pathname)
    send(res, 405, { error: 'method not allowed' })
  } catch (e) {
    send(res, 400, { error: 'bad request' })
  }
})

prune()
setInterval(prune, 6 * 3600000)
server.listen(PORT, () => console.log(`Worker Tracker server on http://localhost:${PORT}`))
