'use strict';
/**
 * fb-relay control API (Vercel, no dependencies).
 *
 * The phone app talks to this API; the API never runs ffmpeg itself. Every
 * "start" dispatches a GitHub Actions run in GH_REPO, and the run publishes
 * status/<channel>.json back to that repo. This API reads it back.
 *
 * Env: API_KEY, GH_TOKEN, GH_REPO (owner/name), STATE_KEY (base64 32 bytes)
 */
const crypto = require('crypto');

const GH_API = 'https://api.github.com';
const DISPATCH_TYPE = 'relay_start';
const DEFAULT_DURATION = 19800; // 5.5h, under the 6h job cap

const ENV = process.env;
const API_KEY = ENV.API_KEY || '';
const GH_TOKEN = ENV.GH_TOKEN || '';
const GH_REPO = ENV.GH_REPO || '';
const STATE_KEY = ENV.STATE_KEY || '';
const BRANCH = ENV.GH_BRANCH || 'main';

/* ---------- helpers ---------- */

function send(res, code, body) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (_) { return {}; }
}

function ghHeaders() {
  return {
    Authorization: `Bearer ${GH_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'fb-relay-api',
  };
}

async function gh(pathname, init = {}) {
  const r = await fetch(`${GH_API}/repos/${GH_REPO}${pathname}`, {
    ...init,
    headers: { ...ghHeaders(), ...(init.headers || {}) },
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { json = { raw: text }; }
  return { ok: r.ok, status: r.status, json };
}

async function readFile(pathname) {
  const r = await gh(`/contents/${pathname}?ref=${BRANCH}`);
  if (!r.ok) return { content: null, sha: null };
  const body = r.json || {};
  const content = body.content ? Buffer.from(body.content, 'base64').toString('utf8') : null;
  return { content, sha: body.sha || null };
}

async function writeFile(pathname, content, message) {
  const existing = await readFile(pathname);
  const body = {
    message,
    content: Buffer.from(content, 'utf8').toString('base64'),
    branch: BRANCH,
  };
  if (existing.sha) body.sha = existing.sha;
  const r = await gh(`/contents/${pathname}`, {
    method: 'PUT',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
  return r.ok;
}

/* ---------- encrypted settings ---------- */

function keyBytes() {
  const raw = Buffer.from(STATE_KEY, 'base64');
  if (raw.length === 32) return raw;
  return crypto.createHash('sha256').update(STATE_KEY).digest();
}

function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyBytes(), iv);
  const enc = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}

function open(payload) {
  if (!payload) return {};
  try {
    const buf = Buffer.from(payload, 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const enc = buf.subarray(28);
    const d = crypto.createDecipheriv('aes-256-gcm', keyBytes(), iv);
    d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(enc), d.final()]).toString('utf8'));
  } catch (_) { return {}; }
}

/* ---------- state ---------- */

async function loadState() {
  const { content } = await readFile('state/state.json');
  if (!content) return { channels: [], settings: '' };
  try {
    const parsed = JSON.parse(content);
    return { channels: parsed.channels || [], settings: parsed.settings || '' };
  } catch (_) { return { channels: [], settings: '' }; }
}

async function saveState(state) {
  const body = { channels: state.channels || [], settings: state.settings || '' };
  return writeFile('state/state.json', JSON.stringify(body, null, 1), 'state: update');
}

async function loadStatus(channelId) {
  const { content } = await readFile(`status/${channelId}.json`);
  if (!content) return null;
  try { return JSON.parse(content); } catch (_) { return null; }
}

function publicChannel(ch, status) {
  const st = status || {};
  const now = Date.now();
  let remaining = null;
  if (st.ends_at) {
    const end = Date.parse(st.ends_at);
    if (!Number.isNaN(end)) remaining = Math.max(0, Math.round((end - now) / 1000));
  }
  return {
    id: ch.id,
    name: ch.name || '',
    source_url: ch.source_url || '',
    status: st.phase || ch.status || 'idle',
    playback_url: st.playback_url || '',
    playback_kind: st.playback_kind || '',
    error: st.error || '',
    job_id: ch.job_id || null,
    run_id: st.run_id || null,
    run_url: st.run_url || null,
    started_at: st.started_at || null,
    ends_at: st.ends_at || null,
    elapsed_seconds: st.elapsed_seconds || 0,
    remaining_seconds: remaining,
    updated_at: st.updated_at || null,
  };
}

/* ---------- GitHub Actions ---------- */

async function dispatch(payload) {
  const r = await gh('/dispatches', {
    method: 'POST',
    body: JSON.stringify({ event_type: DISPATCH_TYPE, client_payload: payload }),
    headers: { 'Content-Type': 'application/json' },
  });
  return r.ok;
}

async function cancelRun(runId) {
  if (!runId) return false;
  const r = await gh(`/actions/runs/${runId}/cancel`, { method: 'POST' });
  return r.ok;
}

/* ---------- routing ---------- */

function parts(req) {
  const url = new URL(req.url, 'https://x');
  // vercel.json rewrites every path to /api/index?__path=<original>
  const original = url.searchParams.get('__path');
  const pathname = original ? '/' + original : url.pathname;
  let segs = pathname.split('/').filter(Boolean);
  if (segs[0] === 'api') segs = segs.slice(1);
  return { segs, query: url.searchParams };
}

async function handle(req, res) {
  if (req.method === 'OPTIONS') return send(res, 204, {});
  const { segs, query } = parts(req);
  const body = await readBody(req);
  const route = segs.join('/');

  if (route === 'health' || route === '') {
    return send(res, 200, { ok: true, status: 'online', service: 'fb-relay', version: '1.0.0' });
  }

  const provided = req.headers['x-api-key'] || query.get('api_key') || body.api_key || '';
  if (API_KEY && provided !== API_KEY) {
    return send(res, 401, { error: 'unauthorized', message: 'invalid or missing X-API-Key' });
  }

  const state = await loadState();

  // settings
  if (route === 'settings') {
    if (req.method === 'GET') {
      const s = open(state.settings);
      return send(res, 200, {
        fb_token_set: !!s.fb_token,
        stream_key_set: !!s.stream_key,
        refresh_hours: s.refresh_hours || 11,
      });
    }
    if (req.method === 'POST' || req.method === 'PUT') {
      const current = open(state.settings);
      const next = {
        fb_token: body.fb_token || body.fb_access_token || current.fb_token || '',
        stream_key: body.stream_key || body.fb_stream_key || current.stream_key || '',
        refresh_hours: Number(body.refresh_hours || current.refresh_hours || 11),
      };
      state.settings = seal(next);
      await saveState(state);
      return send(res, 200, { ok: true, fb_token_set: !!next.fb_token, stream_key_set: !!next.stream_key, refresh_hours: next.refresh_hours });
    }
  }

  // channel collection
  if (route === 'channels') {
    if (req.method === 'GET') {
      const out = [];
      for (const ch of state.channels) out.push(publicChannel(ch, await loadStatus(ch.id)));
      return send(res, 200, { channels: out });
    }
    if (req.method === 'POST') {
      const source = body.source_url || body.url || body.source || '';
      if (!source) return send(res, 400, { error: 'source_url required' });
      const ch = {
        id: 'ch' + crypto.randomBytes(4).toString('hex'),
        name: body.name || source.split('/').pop() || 'channel',
        source_url: source,
        status: 'idle',
        job_id: null,
        created_at: new Date().toISOString(),
      };
      state.channels.push(ch);
      await saveState(state);
      return send(res, 201, { channel: publicChannel(ch, null) });
    }
  }

  if (segs[0] === 'channels' && segs[1]) {
    const ch = state.channels.find((c) => c.id === segs[1]);
    if (!ch) return send(res, 404, { error: 'channel_not_found' });
    const action = segs[2] || '';

    if (!action && req.method === 'GET') {
      return send(res, 200, { channel: publicChannel(ch, await loadStatus(ch.id)) });
    }
    if (!action && (req.method === 'DELETE')) {
      const st = await loadStatus(ch.id);
      if (st && st.run_id) await cancelRun(st.run_id);
      state.channels = state.channels.filter((c) => c.id !== ch.id);
      await saveState(state);
      return send(res, 200, { ok: true });
    }
    if (action === 'status' && req.method === 'GET') {
      const st = await loadStatus(ch.id);
      if (!st) return send(res, 200, { channel: publicChannel(ch, null), playback_url: '' });
      return send(res, 200, { channel: publicChannel(ch, st), playback_url: st.playback_url || '', ...publicChannel(ch, st) });
    }
    if (action === 'start' && (req.method === 'POST' || req.method === 'GET')) {
      const s = open(state.settings);
      const fbToken = body.fb_token || body.fb_access_token || s.fb_token || '';
      const streamKey = body.stream_key || body.fb_stream_key || s.stream_key || '';
      const source = body.source_url || body.url || ch.source_url;
      if (!fbToken || !streamKey) {
        return send(res, 400, { error: 'missing_credentials', message: 'Facebook access token and stream key are required' });
      }
      if (!source) return send(res, 400, { error: 'source_url required' });
      const jobId = 'job' + crypto.randomBytes(6).toString('hex');
      const ok = await dispatch({
        job_id: jobId,
        channel_id: ch.id,
        source_url: source,
        stream_key: streamKey,
        fb_token: fbToken,
        duration_seconds: Number(body.duration_seconds || DEFAULT_DURATION),
        refresh_hours: Number(body.refresh_hours || s.refresh_hours || 11),
      });
      if (!ok) return send(res, 502, { error: 'dispatch_failed', message: 'could not start the relay job' });
      ch.job_id = jobId;
      ch.status = 'starting';
      ch.source_url = source;
      await saveState(state);
      return send(res, 200, { ok: true, job_id: jobId, status: 'starting', channel: publicChannel(ch, null) });
    }
    if (action === 'stop' && (req.method === 'POST' || req.method === 'GET')) {
      const st = await loadStatus(ch.id);
      const cancelled = st && st.run_id ? await cancelRun(st.run_id) : false;
      ch.status = 'idle';
      await saveState(state);
      return send(res, 200, { ok: true, stopped: true, cancelled_run: cancelled });
    }
  }

  // M3U playlist of everything currently playing
  if (route === 'playlist.m3u') {
    const lines = ['#EXTM3U'];
    for (const ch of state.channels) {
      const st = await loadStatus(ch.id);
      if (st && st.playback_url) {
        lines.push(`#EXTINF:-1 tvg-name="${ch.name}",${ch.name}`);
        lines.push(st.playback_url);
      }
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.end(lines.join('\n') + '\n');
    return;
  }

  return send(res, 404, { error: 'not_found', path: '/' + route });
}

module.exports = async function (req, res) {
  try {
    await handle(req, res);
  } catch (err) {
    send(res, 500, { error: 'server_error', message: String((err && err.message) || err) });
  }
};
