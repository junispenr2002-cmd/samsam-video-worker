// SamSam render worker: HTML in, MP4 out.
// Plays the page on a virtual clock (timers, requestAnimationFrame, Date, CSS animations and transitions),
// screenshots it 30 times a second and pipes the frames to ffmpeg (H.264).
//
//   GET    /health            public, for Render's health check
//   GET    /ping              key required: {ok, version}
//   POST   /render            key required: {html,width,height,outW,outH,fps,seconds} -> 202 {id}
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

const VERSION = '1.0.0';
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

app.post('/render', auth, express.json({ limit: '100mb' }), (req, res) => {
  const b = req.body || {};
  if (typeof b.html !== 'string' || !b.html.trim()) { return res.status(400).json({ error: 'No HTML.' }); }
  if (queue.length >= MAX_QUEUE) { return res.status(429).json({ error: 'The worker queue is full. Try again in a minute.' }); }
  const job = {
    id: randomUUID(), state: 'queued', done: 0, total: 0, error: '', created: Date.now(), cancelled: false, file: null,
    params: {
      html: b.html,
      width: num(b.width, 1080, 200, 4000), height: num(b.height, 1920, 200, 4000),
      outW: even(num(b.outW, 1080, 2, 4000)), outH: even(num(b.outH, 1920, 2, 4000)),
      seconds: num(b.seconds, 15, 1, 300),
    },
  };
  job.total = job.params.seconds * FPS;
  jobs.set(job.id, job);
  queue.push(job);
  pump();
  res.status(202).json({ id: job.id });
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
    try { await render(job); job.state = job.cancelled ? 'cancelled' : 'done'; }
    catch (e) { job.state = job.cancelled ? 'cancelled' : 'failed'; job.error = String(e && e.message ? e.message : e).slice(0, 400); console.error('job', job.id, e); }
    job.params.html = ''; // free the memory
  }
  working = false;
}

async function render(job) {
  const { html, width, height, outW, outH, seconds } = job.params;
  const total = Math.round(seconds * FPS);
  const out = path.join(TMP, job.id + '.mp4');
  const T0 = new Date('2026-01-01T00:00:00Z');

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
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-r', String(FPS),
      '-movflags', '+faststart', out,
    ]);
    ff.stderr.on('data', (d) => { ffErr += d; });
    ff.on('exit', (c) => { ffExit = c; });
    ff.stdin.on('error', () => { /* reported through the exit code */ });

    let at = 0;
    for (let i = 0; i < total; i++) {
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
      const shot = await page.screenshot({ type: 'jpeg', quality: 92 });
      await new Promise((resolve) => { if (!ff.stdin.write(shot)) { ff.stdin.once('drain', resolve); } else { resolve(); } });
      job.done = i + 1;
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
  for (const [id, j] of jobs) {
    if (now - j.created > KEEP_MS && j.state !== 'running' && j.state !== 'queued') {
      if (j.file) { fs.rm(j.file, { force: true }, () => {}); }
      jobs.delete(id);
    }
  }
}, 60 * 1000).unref();

app.listen(PORT, () => console.log(`SamSam render worker ${VERSION} listening on ${PORT}`));
