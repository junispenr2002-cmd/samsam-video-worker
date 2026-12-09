// SamSam render worker: HTML in, MP4 out.
// Plays the page on a virtual clock (timers, requestAnimationFrame, Date, CSS animations and transitions),
// screenshots it 30 times a second and pipes the frames to ffmpeg (H.264).
//
//   GET    /health            public, for Render's health check
//   GET    /ping              key required: {ok, version}
//   POST   /pages             key required: {html} -> 201 {pageId}   (upload the page once, render many pieces of it)
//   POST   /render            key required: {pageId|html,width,height,outW,outH,startFrame,frames} -> 202 {id}
//                             (or the old form: {html,...,seconds}: the whole video in one go)
//   POST   /assemble          key required: {parts:[{url,key,id}]} -> 202 {id}   (downloads the pieces from the workers and joins them)
//   GET    /jobs/:id          key required: {state: queued|running|done|failed|cancelled, done, total, error}
//   GET    /jobs/:id/video    key required: the MP4
//   DELETE /jobs/:id          key required: cancel / delete
//
// The key is the WORKER_KEY environment variable, sent as "Authorization: Bearer <key>".

import express from 'express';
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const VERSION = '1.1.0';
const KEY = process.env.WORKER_KEY || '';
const PORT = Number(process.env.PORT) || 10000;
const FPS = 30;
const MAX_QUEUE = 5;
const KEEP_MS = 30 * 60 * 1000;
const TMP = path.join(os.tmpdir(), 'sslps');
fs.mkdirSync(TMP, { recursive: true });

if (!KEY) { console.error('WORKER_KEY is not set. Add it under Environment on Render.'); process.exit(1); }

const sha = (s) => createHash('sha256').update(String(s)).digest();
function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const given = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (timingSafeEqual(sha(given), sha(KEY))) { return next(); }
  res.status(401).json({ error: 'Wrong or missing key.' });
}

const app = express();
app.disable('x-powered-by');
app.get('/health', (req, res) => res.json({ ok: true }));
app.get('/ping', auth, (req, res) => res.json({ ok: true, version: VERSION }));

const jobs = new Map();
const queue = [];
let working = false;

const num = (v, d, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const even = (n) => n - (n % 2);

const pages = new Map();
app.post('/pages', auth, express.json({ limit: '100mb' }), (req, res) => {
  const b = req.body || {};
  if (typeof b.html !== 'string' || !b.html.trim()) { return res.status(400).json({ error: 'No HTML.' }); }
  while (pages.size >= 20) { const [k, v] = pages.entries().next().value; fs.rm(v.file, { force: true }, () => {}); pages.delete(k); }
  const pageId = randomUUID();
  const file = path.join(TMP, 'page-' + pageId + '.html');
  fs.writeFileSync(file, b.html);
  pages.set(pageId, { file, created: Date.now() });
  res.status(201).json({ pageId });
});

function newJob(kind, params) {
  return { id: randomUUID(), kind, state: 'queued', done: 0, total: 0, error: '', created: Date.now(), cancelled: false, file: null, params };
}
function enqueue(job, res) {
  if (queue.length >= MAX_QUEUE) { return res.status(429).json({ error: 'The worker queue is full. Try again in a minute.' }); }
  jobs.set(job.id, job);
  queue.push(job);
  pump();
  res.status(202).json({ id: job.id });
}

app.post('/render', auth, express.json({ limit: '100mb' }), (req, res) => {
  const b = req.body || {};
  let pageFile = null, html = null;
  if (typeof b.pageId === 'string') {
    const pg = pages.get(b.pageId);
    if (!pg || !fs.existsSync(pg.file)) { return res.status(410).json({ error: 'The worker no longer has the page (it restarted). Send it again.' }); }
    pageFile = pg.file;
  } else if (typeof b.html === 'string' && b.html.trim()) {
    html = b.html;
  } else { return res.status(400).json({ error: 'No HTML.' }); }
  const startFrame = num(b.startFrame, 0, 0, 9000);
  const frames = b.frames !== undefined ? num(b.frames, FPS, 1, 9000) : num(b.seconds, 15, 1, 300) * FPS;
  const job = newJob('render', {
    html, pageFile,
    width: num(b.width, 1080, 200, 4000), height: num(b.height, 1920, 200, 4000),
    outW: even(num(b.outW, 1080, 2, 4000)), outH: even(num(b.outH, 1920, 2, 4000)),
    startFrame, frames,
  });
  job.total = frames;
  enqueue(job, res);
});

function okBase(u) {
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:') { return false; }
    const h = x.hostname.toLowerCase();
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(h) || h.includes('[') || h.endsWith('.internal') || h.endsWith('.local')) { return false; }
    return x.pathname === '/' || x.pathname === '';
  } catch (e) { return false; }
}
app.post('/assemble', auth, express.json({ limit: '1mb' }), (req, res) => {
  const list = Array.isArray(req.body && req.body.parts) ? req.body.parts : [];
  if (!list.length || list.length > 1000) { return res.status(400).json({ error: 'No parts.' }); }
  const parts = [];
  for (const p of list) {
    if (!p || !okBase(p.url) || typeof p.key !== 'string' || !p.key || !/^[A-Za-z0-9-]{8,64}$/.test(String(p.id))) { return res.status(400).json({ error: 'A part has a bad address, key or id.' }); }
    parts.push({ url: new URL(p.url).origin, key: p.key, id: String(p.id) });
  }
  const job = newJob('assemble', { parts });
  job.total = parts.length;
  enqueue(job, res);
});

function mine(req, res) {
  const j = jobs.get(req.params.id);
  if (!j) { res.status(404).json({ error: 'Unknown job (the worker may have restarted).' }); return null; }
  return j;
}
app.get('/jobs/:id', auth, (req, res) => {
  const j = mine(req, res); if (!j) { return; }
  res.json({ state: j.state, done: j.done, total: j.total, error: j.error });
});
app.get('/jobs/:id/video', auth, (req, res) => {
  const j = mine(req, res); if (!j) { return; }
  if (j.state !== 'done' || !j.file) { return res.status(409).json({ error: 'The video is not ready.' }); }
  res.setHeader('Content-Type', 'video/mp4');
  res.sendFile(j.file);
});
app.delete('/jobs/:id', auth, (req, res) => {
  const j = mine(req, res); if (!j) { return; }
  j.cancelled = true;
  if (j.state === 'queued') { j.state = 'cancelled'; }
  res.json({ ok: true });
});

async function pump() {
  if (working) { return; }
  working = true;
  while (queue.length) {
    const job = queue.shift();
    if (job.cancelled) { job.state = 'cancelled'; continue; }
    job.state = 'running';
    try { await (job.kind === 'assemble' ? assemble(job) : render(job)); job.state = job.cancelled ? 'cancelled' : 'done'; }
    catch (e) { job.state = job.cancelled ? 'cancelled' : 'failed'; job.error = String(e && e.message ? e.message : e).slice(0, 400); console.error('job', job.id, e); }
    job.params = {}; // free the memory
  }
  working = false;
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', args);
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error('ffmpeg failed: ' + err.slice(0, 300)))));
  });
}

async function assemble(job) {
  const { parts } = job.params;
  const dir = path.join(TMP, 'asm-' + job.id);
  const out = path.join(TMP, job.id + '.mp4');
  fs.mkdirSync(dir, { recursive: true });
  try {
    const lines = [];
    for (let i = 0; i < parts.length; i++) {
      if (job.cancelled) { throw new Error('Cancelled.'); }
      const p = parts[i];
      const r = await fetch(`${p.url}/jobs/${p.id}/video`, { headers: { Authorization: 'Bearer ' + p.key }, signal: AbortSignal.timeout(180000) });
      if (!r.ok || !r.body) { throw new Error(`Piece ${i + 1} of ${parts.length} could not be fetched from ${new URL(p.url).host} (HTTP ${r.status}).`); }
      const f = path.join(dir, String(i).padStart(4, '0') + '.mp4');
      await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(f));
      lines.push(`file '${f}'`);
      job.done = i + 1;
    }
    fs.writeFileSync(path.join(dir, 'list.txt'), lines.join('\n') + '\n');
    await runFfmpeg(['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'list.txt'), '-c', 'copy', '-movflags', '+faststart', out]);
    job.file = out;
  } finally {
    fs.rm(dir, { recursive: true, force: true }, () => {});
    if (!job.file) { fs.rm(out, { force: true }, () => {}); }
  }
}

async function render(job) {
  const { pageFile, width, height, outW, outH, startFrame, frames } = job.params;
  const html = job.params.html !== null && job.params.html !== undefined ? job.params.html : fs.readFileSync(pageFile, 'utf8');
  const f0 = startFrame, f1 = startFrame + frames, total = frames;
  const out = path.join(TMP, job.id + '.mp4');
  const T0 = new Date('2026-01-01T00:00:00Z');
  job.t0 = Date.now();
  console.log(`job ${job.id.slice(0, 8)}: start, frames ${f0}-${f1 - 1}, ${width}x${height} -> ${outW}x${outH}, ${Math.round(html.length / 1024)} KB of HTML`);

  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  let ff = null, ffErr = '', ffExit = null;
  try {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await page.clock.install({ time: T0 });
    await page.goto('about:blank');
    // The clock runs by itself after install(), so by now it is already past T0. Jump to a moment safely in the future
    // (nothing is on the page yet, so nothing fires) and pause there: from here the page's time only moves when we say so.
    await page.clock.pauseAt(new Date(T0.getTime() + 60000));
    await page.setContent(html, { waitUntil: 'load', timeout: 60000 });
    await page.evaluate(async () => {
      await Promise.all(Array.from(document.images).map((i) => (i.decode ? i.decode().catch(() => null) : null)));
      if (document.fonts && document.fonts.ready) { await document.fonts.ready; }
    });

    ff = spawn('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
      '-vf', `scale=${outW}:${outH}:flags=lanczos,format=yuv420p`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-r', String(FPS), '-bf', '0', '-g', '30', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart', out,
    ]);
    ff.stderr.on('data', (d) => { ffErr += d; });
    ff.on('exit', (c) => { ffExit = c; });
    ff.stdin.on('error', () => { /* reported through the exit code */ });

    let at = 0;
    for (let i = 0; i < f1; i++) { // frames before f0 are played but not captured, so this piece starts exactly where the page would be
      if (job.cancelled) { throw new Error('Cancelled.'); }
      if (ffExit !== null) { throw new Error('ffmpeg stopped: ' + ffErr.slice(0, 200)); }
      const target = Math.round((i * 1000) / FPS);
      if (target > at) { await page.clock.runFor(target - at); at = target; }
      // CSS animations and transitions: pause them all and put each at its own moment on the virtual timeline.
      await page.evaluate((t) => {
        const W = window.__sslps || (window.__sslps = new WeakMap());
        document.getAnimations().forEach((a) => {
          if (!W.has(a)) { W.set(a, t); }
          try { a.pause(); a.currentTime = t - W.get(a); } catch (e) { /* ignore */ }
        });
      }, target);
      if (i < f0) { continue; }
      const shot = await page.screenshot({ type: 'jpeg', quality: 92 });
      await new Promise((resolve) => { if (!ff.stdin.write(shot)) { ff.stdin.once('drain', resolve); } else { resolve(); } });
      job.done = i - f0 + 1;
      if (job.done % 30 === 0 || job.done === 1) {
        const mb = Math.round(process.memoryUsage().rss / 1048576);
        console.log(`job ${job.id.slice(0, 8)}: frame ${job.done}/${total}, ${Math.round((Date.now() - job.t0) / job.done)} ms per frame, node ${mb} MB`);
      }
    }
    await new Promise((resolve) => { ff.on('exit', resolve); ff.stdin.end(); if (ffExit !== null) { resolve(); } });
    if (ffExit !== 0) { throw new Error('ffmpeg failed: ' + ffErr.slice(0, 300)); }
    job.file = out;
  } finally {
    if (ff && ffExit === null) { ff.kill('SIGKILL'); }
    await browser.close().catch(() => {});
    if (!job.file) { fs.rm(out, { force: true }, () => {}); }
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [pid, pg] of pages) { if (now - pg.created > KEEP_MS) { fs.rm(pg.file, { force: true }, () => {}); pages.delete(pid); } }
  for (const [id, j] of jobs) {
    if (now - j.created > KEEP_MS && j.state !== 'running' && j.state !== 'queued') {
      if (j.file) { fs.rm(j.file, { force: true }, () => {}); }
      jobs.delete(id);
    }
  }
}, 60 * 1000).unref();

app.listen(PORT, () => console.log(`SamSam render worker ${VERSION} listening on ${PORT}`));
