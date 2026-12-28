'use strict';
/**
 * fb-relay control API — drop-in replacement for the Node/Express server that
 * ships in the fb-relay Android repo. Same paths, same envelope, same field
 * names, same X-API-Key rule. The only difference: ffmpeg does not run here.
 * Every relay is a GitHub Actions run in GH_REPO; the run publishes
 * status/<channel_id>.json back to the repo and this API reads it.
 *
 * Env: API_KEY, GH_TOKEN, GH_REPO (owner/name), STATE_KEY (base64, 32 bytes)
 */
const crypto = require('crypto');

const GH_API = 'https://api.github.com';
const DISPATCH_TYPE = 'relay_start';
const DEFAULT_DURATION = 19800;   // 5.5h, under the 6h job cap
const FB_CDN_LIFETIME_MS = 12 * 3600 * 1000;
const MAX_CHANNELS_PER_HOUR = 10;

const ENV = process.env;
const API_KEY = (ENV.API_KEY || '').trim();
const GH_TOKEN = ENV.GH_TOKEN || '';
const GH_REPO = ENV.GH_REPO || '';
const STATE_KEY = ENV.STATE_KEY || '';
const BRANCH = ENV.GH_BRANCH || 'main';

/* ---------------- response helpers (identical to the Express server) ---------------- */

function sendJson(res, status, body, headers) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (headers) for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}
function ok(res, data, status = 200) {
  return sendJson(res, status, { ok: true, data, error: null });
}
function fail(res, error, status = 400) {
  return sendJson(res, status, { ok: false, data: null, error: String(error || 'Unknown error') });
}
function sendM3u(res, text, filename, inline) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'audio/x-mpegurl');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename}"`);
  res.end(text);
}

async function readBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (_) { return {}; }
}

/* ---------------- GitHub ---------------- */

async function gh(pathname, init = {}) {
  const r = await fetch(`${GH_API}/repos/${GH_REPO}${pathname}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${GH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'fb-relay-api',
      ...(init.headers || {}),
    },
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
  return {
    content: body.content ? Buffer.from(body.content, 'base64').toString('utf8') : null,
    sha: body.sha || null,
  };
}

async function writeFile(pathname, content, message, sha) {
  const body = {
    message,
    content: Buffer.from(content, 'utf8').toString('base64'),
    branch: BRANCH,
  };
  let existing = sha;
  if (existing === undefined) {
    const cur = await readFile(pathname);
    existing = cur.sha;
  }
  if (existing) body.sha = existing;
  const r = await gh(`/contents/${pathname}`, {
    method: 'PUT',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
  return r.ok;
}

/* ---------------- encrypted settings ---------------- */

function keyBytes() {
  const raw = Buffer.from(STATE_KEY, 'base64');
  return raw.length === 32 ? raw : crypto.createHash('sha256').update(STATE_KEY).digest();
}
function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyBytes(), iv);
  const enc = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}
function unseal(payload) {
  if (!payload) return {};
  try {
    const buf = Buffer.from(payload, 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', keyBytes(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
  } catch (_) { return {}; }
}

/* ---------------- state ---------------- */

const EMPTY_STATE = { channels: [], settings: '', logs: [], createTimes: [] };

async function loadState() {
  const { content, sha } = await readFile('state/state.json');
  if (!content) return { state: { ...EMPTY_STATE }, sha: null };
  try {
    const parsed = JSON.parse(content);
    return { state: { ...EMPTY_STATE, ...parsed }, sha };
  } catch (_) {
    return { state: { ...EMPTY_STATE }, sha };
  }
}

async function saveState(state, sha) {
  const body = {
    channels: state.channels || [],
    settings: state.settings || '',
    logs: (state.logs || []).slice(0, 100),
    createTimes: (state.createTimes || []).slice(-50),
  };
  let attempt = 0;
  let currentSha = sha;
  while (attempt < 3) {
    const okWrite = await writeFile('state/state.json', JSON.stringify(body, null, 1), 'state: update', currentSha);
    if (okWrite) return true;
    const cur = await readFile('state/state.json');
    currentSha = cur.sha;
    attempt += 1;
  }
  return false;
}

function addLog(state, channelId, level, message) {
  const logs = state.logs || [];
  const lastId = logs.length ? Number(logs[0].id) || 0 : 0;
  logs.unshift({
    id: lastId + 1,
    channel_id: channelId || null,
    level,
    message,
    created_at: new Date().toISOString(),
  });
  state.logs = logs.slice(0, 100);
}

async function loadStatus(channelId) {
  const { content } = await readFile(`status/${channelId}.json`);
  if (!content) return null;
  try { return JSON.parse(content); } catch (_) { return null; }
}


/* ---------------- facebook link resolver (public videos, no token) ---------------- */

const FB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function unescapeFb(s) {
  return String(s).replace(/\\u0025/g, '%').replace(/\\u0026/g, '&')
    .replace(/\\u003D/g, '=').replace(/\\\//g, '/').replace(/\\"/g, '"');
}

async function fetchText(url) {
  const r = await fetch(url, { headers: { 'User-Agent': FB_UA, 'Accept-Language': 'en-US,en;q=0.9' } });
  return { status: r.status, text: await r.text() };
}

function grabFb(html, key) {
  const m = new RegExp('\\\\?"' + key + '\\\\?":\\\\?"(https:(?:[^"\\\\]|\\\\.)+?)\\\\?"').exec(html);
  return m ? unescapeFb(m[1]) : null;
}

async function resolveFacebookLink(source) {
  const out = { hd: null, sd: null, dash: null, error: null, video_id: null };
  let vid = null;
  for (const re of [/\/videos\/(\d{6,})/, /\/reel\/(\d{6,})/, /[?&]v=(\d{6,})/]) {
    const m = re.exec(source);
    if (m) { vid = m[1]; break; }
  }
  out.video_id = vid;
  const pages = [];
  if (vid) pages.push(`https://www.facebook.com/video/embed?video_id=${vid}`);
  pages.push(`https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(source)}&show_text=false&width=560`);
  let lastErr = null;
  for (const page of pages) {
    let html;
    try {
      const res = await fetchText(page);
      if (res.status >= 400) { lastErr = `HTTP ${res.status} from ${page.includes('embed') ? 'embed' : 'plugin'} page`; continue; }
      html = res.text;
    } catch (err) {
      lastErr = String((err && err.message) || err);
      continue;
    }
    const hd = grabFb(html, 'hd_src');
    const sd = grabFb(html, 'sd_src');
    const dm = /<BaseURL>([^<]+)<\/BaseURL>/.exec(unescapeFb(html));
    if (hd || sd || dm) {
      out.hd = hd; out.sd = sd; out.dash = dm ? dm[1] : null;
      return out;
    }
    if (html.includes('غير متوفر') || html.includes("isn't available") || html.includes('not available')) {
      lastErr = 'the video is not public (Facebook says the content is not available)';
    }
  }
  out.error = lastErr || 'could not find a playback URL; if this is a /share/ link, open it once in a browser and use the full video URL';
  return out;
}

async function applyLinkResolution(ch) {
  const r = await resolveFacebookLink(ch.source);
  const url = r.hd || r.sd || r.dash || null;
  if (!url) {
    ch.status = 'error';
    ch.last_error = r.error || 'could not resolve the Facebook link';
    ch.updated_at = new Date().toISOString();
    return false;
  }
  ch.fb_url = url;
  ch.fb_url_kind = r.dash && r.dash === url ? 'dash' : 'mp4';
  ch.expires_at = expiryFromUrl(url);
  ch.status = 'live';
  ch.last_error = null;
  ch.resolved_at = new Date().toISOString();
  ch.updated_at = ch.resolved_at;
  return true;
}


/* ---------------- facebook RTMP target + Arabic errors ---------------- */

const FB_RTMP_DEFAULT = 'rtmp://live-api-s.facebook.com:443/rtmp';

function parseRtmpTarget(raw) {
  const s = String(raw || '').trim();
  if (!s) return { key: '', ingest: '', host: '', full: false };
  if (/^rtmps?:\/\//i.test(s)) {
    const m = /^rtmps?:\/\/([^/]+)\/(?:rtmp\/)?(.+)$/i.exec(s);
    if (m) {
      const host = m[1];
      const key = m[2].replace(/\/+$/, '');
      return { key, ingest: s, host, full: true };
    }
    return { key: '', ingest: s, host: '', full: true };
  }
  return { key: s, ingest: `${FB_RTMP_DEFAULT}/${s}`, host: 'live-api-s.facebook.com', full: false };
}


/* ---------------- automatic stream key from a Facebook token ---------------- */

async function createLiveVideo(token) {
  if (!token) return { ok: false, error: 'no token' };
  try {
    const url = 'https://graph.facebook.com/v19.0/me/live_videos?status=LIVE_NOW'
      + '&fields=id,stream_url,secure_stream_url,permalink_url'
      + '&access_token=' + encodeURIComponent(token);
    const r = await fetch(url, { method: 'POST' });
    const j = await r.json();
    if (j.error) return { ok: false, error: j.error.message || 'graph error', code: j.error.code };
    const ingest = j.secure_stream_url || j.stream_url || '';
    return { ok: true, id: j.id || null, ingest, permalink: j.permalink_url || null };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

const AR_ERRORS = [
  [/FB_STREAM_KEY is not configured/i, 'مفتاح البث ديال فيسبوك ما مسجلش. دخلو ف الإعدادات (Facebook Live Stream Key).'],
  [/invalid or missing target|invalid target/i, 'مفتاح البث اللي دخلتيه ماشي صالح. عاود كوبي الرابط كامل من Live Producer.'],
  [/source_invalid|Source returned HTTP 404/i, 'رابط المصدر ما لقيناهش (404). تحقق من الرابط.'],
  [/Invalid data found|moov atom not found|could not find codec/i, 'رابط المصدر ماشي بث صالح. خاصو يكون .m3u8 ولا .mpd ولا فيديو مباشر.'],
  [/401|403|Unauthorized|Forbidden/i, 'المصدر رفض الاتصال. خاصو يكون رابط عمومي بلا تسجيل.'],
  [/Connection refused|timed out|Name or service not known|No route to host|Network is unreachable/i, 'ما قدرناش نوصلو للمصدر. تحقق من الرابط ومن الإنترنت.'],
  [/Failed to connect|Server error|I\/O error|rtmp/i, 'فيسبوك رفض الاتصال. تحقق من مفتاح البث ومن أن Live Producer مفتوح.'],
  [/no live video found on this token|OAuthException|access token/i, ''],
  [/توكن|publish_video|permission/i, 'حساب فيسبوك ما عندوش صلاحية النشر. عاود دخل بحسابك من التطبيق.'],
];

function arError(msg) {
  const raw = String(msg || '').trim();
  if (!raw) return null;
  if (/[\u0600-\u06FF]/.test(raw)) return raw; // already Arabic, keep it
  for (const [re, text] of AR_ERRORS) {
    if (re.test(raw)) return text || null;
  }
  return 'ما قدرناش نشغلو البث. تحقق من رابط المصدر ومن مفتاح البث ديال فيسبوك.';
}

async function fetchRunState(runId) {
  if (!runId) return null;
  const r = await gh(`/actions/runs/${runId}`);
  if (!r.ok) return null;
  const j = r.json || {};
  return { status: j.status || null, conclusion: j.conclusion || null };
}

/* ---------------- channel shaping (matches relay.formatChannelResponse) ---------------- */

const PHASE_TO_STATUS = {
  starting: 'pending',
  running: 'live',
  ended: 'ended',
  error: 'error',
};


function expiryFromUrl(url) {
  if (!url) return null;
  const m = /[?&]oe=([0-9A-Fa-f]{8,})/.exec(String(url));
  if (!m) return null;
  const ts = parseInt(m[1], 16);
  if (!Number.isFinite(ts) || ts < 1600000000) return null;
  return new Date(ts * 1000).toISOString();
}

function shapeChannel(ch, st, run) {
  const phase = st && st.phase ? st.phase : null;
  let status = phase ? (PHASE_TO_STATUS[phase] || ch.status || 'pending') : (ch.status || 'pending');
  if (ch.mode !== 'link') {
    // A push channel's truth is the Actions run, not the worker's own phase:
    // the worker marks "error" whenever the Graph lookup fails (it does that
    // every time when no Facebook token is configured) even while ffmpeg is
    // pushing fine. Only a non-token error should turn the channel red.
    const errText = (st && st.error) || '';
    const tokenOnly = /live video found on this token|OAuthException|access token|Graph API/i.test(errText);
    if (run && run.status === 'queued') status = 'starting';
    else if (run && run.status === 'in_progress') status = (phase === 'error' && !tokenOnly) ? 'error' : 'live';
    else if (run && run.status === 'completed') status = run.conclusion === 'success' ? 'ended' : 'error';
    else if (!run && status === 'pending') status = 'starting';
  }
  const playback = (st && st.playback_url) || ch.fb_url || null;
  const kind = (st && st.playback_kind) || ch.fb_url_kind || '';
  const startedAt = st && st.started_at ? Date.parse(st.started_at) : null;
  const expiresAt = expiryFromUrl(playback)
    || (startedAt && Number.isFinite(startedAt)
      ? new Date(startedAt + FB_CDN_LIFETIME_MS).toISOString()
      : (ch.expires_at || null));
  return {
    id: ch.id,
    name: ch.name,
    source: ch.source,
    fb_url: playback,
    fb_url_hls: kind === 'hls' ? playback : (ch.fb_url_hls || null),
    fb_url_dash: kind === 'dash' ? playback : (ch.fb_url_dash || null),
    status,
    last_error: arError((st && st.error) || ch.last_error || ''),
    expires_at: expiresAt,
    bytes_pushed: (st && st.bytes_pushed) || ch.bytes_pushed || 0,
    ffmpeg_alive: phase === 'running',
    running: phase === 'running' || phase === 'starting',
    updated_at: (st && st.updated_at) || ch.updated_at || null,
  };
}

function pickM3uUrl(ch, format) {
  if (format === 'hls') return ch.fb_url_hls || ch.fb_url || ch.fb_url_dash || '';
  if (format === 'dash') return ch.fb_url_dash || ch.fb_url || ch.fb_url_hls || '';
  return ch.fb_url_hls || ch.fb_url || ch.fb_url_dash || '';
}

function buildM3uEntry(ch, format) {
  const url = pickM3uUrl(ch, format);
  if (!url) return '';
  const safeName = String(ch.name || ch.id).replace(/[\r\n]/g, ' ');
  return `#EXTINF:-1 tvg-id="${ch.id}" tvg-name="${safeName}" group-title="fb-relay",${safeName}\n${url}\n`;
}

async function shapeChannelLive(ch) {
  const st = await loadStatus(ch.id);
  const run = ch.mode === 'link' ? null : await fetchRunState(st && st.run_id);
  return shapeChannel(ch, st, run);
}

/* ---------------- actions ---------------- */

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

function newChannelId() {
  return `ch_${crypto.randomBytes(4).toString('hex')}`;
}

function isFacebookLink(source) {
  return /^https?:\/\/([a-z0-9.-]+\.)?(facebook\.com|fb\.watch|fb\.com)\//i.test(String(source || ''));
}

async function startJob(state, ch, settings, durationSeconds) {
  const fbToken = settings.fb_access_token || '';
  const streamKey = settings.fb_stream_key || '';
  const linkMode = isFacebookLink(ch.source);
  let target = parseRtmpTarget(streamKey);
  if (!linkMode && !target.key && fbToken) {
    // No pasted key, but there is a Facebook token: ask Facebook to open a live
    // video and hand back the RTMP target, key included.
    const live = await createLiveVideo(fbToken);
    if (live.ok && live.ingest) {
      target = parseRtmpTarget(live.ingest);
      ch.live_video_id = live.id || null;
      ch.permalink = live.permalink || null;
      addLog(state, ch.id, 'INFO', 'Facebook returned a live stream key automatically');
    } else {
      ch.status = 'error';
      ch.last_error = 'ما قدرناش نجيبو مفتاح البث من فيسبوك. تحقق من صلاحية التوكن (publish_video) ومن أن الحساب كيقدر يبث مباشر.';
      addLog(state, ch.id, 'ERROR', ch.last_error);
      return { started: false, error: ch.last_error };
    }
  }
  if (!linkMode && !target.key) {
    ch.status = 'error';
    ch.last_error = 'FB_STREAM_KEY is not configured in settings or environment';
    addLog(state, ch.id, 'ERROR', ch.last_error);
    return { started: false, error: ch.last_error };
  }
  const jobId = `job_${crypto.randomBytes(6).toString('hex')}`;
  const sent = await dispatch({
    job_id: jobId,
    channel_id: ch.id,
    source_url: ch.source,
    stream_key: linkMode ? '' : target.key,
    fb_token: fbToken || 'none',
    duration_seconds: durationSeconds || DEFAULT_DURATION,
    refresh_hours: Number(settings.refresh_hours) || 11,
  });
  if (!sent) {
    ch.status = 'error';
    ch.last_error = 'Could not start the relay job on GitHub Actions';
    addLog(state, ch.id, 'ERROR', ch.last_error);
    return { started: false, error: ch.last_error };
  }
  ch.job_id = jobId;
  ch.status = 'pending';
  ch.last_error = null;
  ch.updated_at = new Date().toISOString();
  addLog(state, ch.id, 'INFO', `Spawned relay job ${jobId} for ${ch.source}`);
  return { started: true, jobId };
}

async function stopChannel(state, ch) {
  const st = await loadStatus(ch.id);
  if (st && st.run_id) await cancelRun(st.run_id);
  ch.status = 'ended';
  ch.updated_at = new Date().toISOString();
}

/* ---------------- router ---------------- */

function route(req) {
  const url = new URL(req.url, 'https://x');
  const original = url.searchParams.get('__path');
  const pathname = original ? '/' + original : url.pathname;
  return { pathname, query: url.searchParams };
}

async function handler(req, res) {
  const { pathname, query } = route(req);
  const method = req.method || 'GET';
  const body = await readBody(req);

  // CORS preflight
  if (method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    return res.end();
  }
  res.setHeader('Access-Control-Allow-Origin', '*');

  const isWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
  if (API_KEY && isWrite) {
    const provided = (req.headers['x-api-key'] || '').toString().trim();
    if (provided !== API_KEY) {
      return fail(res, 'Unauthorized: invalid or missing X-API-Key header', 401);
    }
  }

  if (pathname === '/health' || pathname === '/') {
    const { state } = await loadState();
    const uptime = Math.floor(process.uptime());
    return sendJson(res, 200, {
      ok: true,
      uptime,
      channels: state.channels.length,
      data: { uptime, channels: state.channels.length },
      error: null,
    });
  }

  if (pathname === '/api/channels' && method === 'GET') {
    const { state } = await loadState();
    const out = [];
    for (const ch of state.channels) out.push(await shapeChannelLive(ch));
    return ok(res, out);
  }

  if (pathname === '/api/channels' && method === 'POST') {
    const name = String(body.name || '').trim();
    const source = String(body.source || '').trim();
    if (!name) return fail(res, 'Channel name is required', 400);
    if (!/^(https?|rtmp|rtsp):\/\//i.test(source)) {
      return fail(res, 'Valid source URL (http/https/rtmp/rtsp) is required', 400);
    }
    const { state, sha } = await loadState();
    const now = Date.now();
    state.createTimes = (state.createTimes || []).filter((t) => now - t < 3600 * 1000);
    if (state.createTimes.length >= MAX_CHANNELS_PER_HOUR) {
      return fail(res, 'Rate limit exceeded: max 10 channel creations per hour per IP', 429);
    }
    state.createTimes.push(now);

    const settings = unseal(state.settings);
    const ch = {
      id: newChannelId(),
      name,
      source,
      fb_url: null,
      fb_url_hls: null,
      fb_url_dash: null,
      status: 'pending',
      last_error: null,
      expires_at: null,
      bytes_pushed: 0,
      updated_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      mode: isFacebookLink(source) ? 'link' : 'push',
    };
    state.channels.push(ch);
    addLog(state, ch.id, 'INFO', `Created channel '${name}' -> ${source}`);
    if (isFacebookLink(source)) {
      await applyLinkResolution(ch);
      addLog(state, ch.id, ch.status === 'live' ? 'INFO' : 'ERROR',
        ch.status === 'live' ? 'Resolved the Facebook link to a direct playback URL' : (ch.last_error || 'resolve failed'));
    } else {
      await startJob(state, ch, settings, DEFAULT_DURATION);
    }
    await saveState(state, sha);
    return ok(res, await shapeChannelLive(ch), 201);
  }

  const channelMatch = pathname.match(/^\/api\/channels\/([^/]+)(?:\/(status|restart|refresh|m3u))?$/);
  if (channelMatch) {
    const id = decodeURIComponent(channelMatch[1]);
    const sub = channelMatch[2] || '';
    const { state, sha } = await loadState();
    const ch = state.channels.find((c) => c.id === id);
    if (!ch) return fail(res, 'Channel not found', 404);

    if (!sub && method === 'GET') {
      return ok(res, await shapeChannelLive(ch));
    }

    if (sub === 'status' && method === 'GET') {
      const shaped = await shapeChannelLive(ch);
      return ok(res, {
        running: shaped.running,
        ffmpeg_alive: shaped.ffmpeg_alive,
        fb_url: shaped.fb_url,
        fb_url_hls: shaped.fb_url_hls,
        fb_url_dash: shaped.fb_url_dash,
        expires_at: shaped.expires_at,
        last_error: shaped.last_error,
        bytes_pushed: shaped.bytes_pushed,
        status: shaped.status,
      });
    }

    if (sub === 'restart' && method === 'POST') {
      await stopChannel(state, ch);
      const settings = unseal(state.settings);
      await startJob(state, ch, settings, DEFAULT_DURATION);
      await saveState(state, sha);
      return ok(res, await shapeChannelLive(ch));
    }

    if (sub === 'refresh' && method === 'POST' && isFacebookLink(ch.source)) {
      await applyLinkResolution(ch);
      addLog(state, ch.id, 'INFO', 'Re-resolved the Facebook link');
      await saveState(state, sha);
      return ok(res, shapeChannel(ch, null));
    }

    if (sub === 'refresh' && method === 'POST') {
      // A running job re-resolves the Facebook CDN URL every REFRESH_HOURS and
      // reports it in its status file, so an idle channel is refreshed by
      // starting a job; a running one answers with the URL it already holds.
      const st = await loadStatus(ch.id);
      const run = await fetchRunState(st && st.run_id);
      const active = run && (run.status === 'queued' || run.status === 'in_progress');
      if (!active) {
        const settings = unseal(state.settings);
        await startJob(state, ch, settings, DEFAULT_DURATION);
        addLog(state, ch.id, 'INFO', 'Refresh requested; relay job restarted');
        await saveState(state, sha);
        return ok(res, await shapeChannelLive(ch));
      }
      addLog(state, ch.id, 'INFO', 'Refresh requested; the running relay re-resolves the URL on its own schedule');
      ch.updated_at = new Date().toISOString();
      await saveState(state, sha);
      return ok(res, shapeChannel(ch, st, run));
    }

    if (sub === 'm3u' && method === 'GET') {
      const format = String(query.get('format') || '').toLowerCase();
      const shaped = await shapeChannelLive(ch);
      return sendM3u(res, `#EXTM3U\n${buildM3uEntry(shaped, format)}`, `${ch.id}.m3u`, true);
    }

    if (!sub && method === 'DELETE') {
      await stopChannel(state, ch);
      state.channels = state.channels.filter((c) => c.id !== id);
      addLog(state, id, 'INFO', `Deleted channel '${ch.name}'`);
      await saveState(state, sha);
      return ok(res, { deleted: id });
    }
  }

  if (pathname === '/api/playlist.m3u' && method === 'GET') {
    const format = String(query.get('format') || '').toLowerCase();
    const { state } = await loadState();
    let out = '#EXTM3U\n';
    for (const ch of state.channels) {
      const shaped = await shapeChannelLive(ch);
      if (shaped.status === 'ended' || shaped.status === 'error') continue;
      out += buildM3uEntry(shaped, format);
    }
    return sendM3u(res, out, 'fb-relay.m3u', false);
  }

  if (pathname === '/api/settings' && method === 'GET') {
    const { state } = await loadState();
    const s = unseal(state.settings);
    const key = s.fb_stream_key || '';
    return ok(res, {
      has_fb_access_token: Boolean(s.fb_access_token),
      has_fb_stream_key: Boolean(key),
      stream_key_masked: key ? `${key.slice(0, 4)}***${key.slice(-2)}` : null,
      refresh_hours: Number(s.refresh_hours) || 11,
    });
  }

  if (pathname === '/api/settings' && method === 'POST') {
    const { state, sha } = await loadState();
    const current = unseal(state.settings);
    const next = { ...current };
    if (typeof body.fb_access_token === 'string' && body.fb_access_token.trim()) {
      next.fb_access_token = body.fb_access_token.trim();
    }
    if (typeof body.fb_stream_key === 'string' && body.fb_stream_key.trim()) {
      const t = parseRtmpTarget(body.fb_stream_key);
      if (!t.key) {
        return fail(res, 'Facebook target looks wrong: paste the RTMP URL and stream key from Live Producer', 400);
      }
      next.fb_stream_key = t.key;
      next.fb_ingest = t.ingest;
    }
    if (body.refresh_hours !== undefined) {
      next.refresh_hours = Math.min(Math.max(Number(body.refresh_hours) || 11, 1), 24);
    }
    state.settings = seal(next);
    addLog(state, null, 'INFO', 'Updated Facebook Live settings');
    await saveState(state, sha);
    const key = next.fb_stream_key || '';
    return ok(res, {
      has_fb_access_token: Boolean(next.fb_access_token),
      has_fb_stream_key: Boolean(key),
      stream_key_masked: key ? `${key.slice(0, 4)}***${key.slice(-2)}` : null,
      refresh_hours: Number(next.refresh_hours) || 11,
    });
  }

  if (pathname === '/api/settings/test-fb-auth' && method === 'POST') {
    const { state } = await loadState();
    const s = unseal(state.settings);
    const token = String(body.fb_access_token || s.fb_access_token || '').trim();
    if (!token) return ok(res, { valid: false, message: 'No Facebook Access Token provided' });
    try {
      const r = await fetch(`https://graph.facebook.com/v19.0/me?fields=id,name&access_token=${encodeURIComponent(token)}`);
      const json = await r.json();
      if (!r.ok || json.error) {
        return ok(res, { valid: false, message: (json.error && json.error.message) || `HTTP ${r.status}` });
      }
      return ok(res, { valid: true, id: json.id, name: json.name, message: `Authenticated as ${json.name || json.id}` });
    } catch (err) {
      return ok(res, { valid: false, message: String(err.message || err) });
    }
  }

  if (pathname === '/api/settings/test-stream-key' && method === 'POST') {
    const { state } = await loadState();
    const s = unseal(state.settings);
    const key = String(body.fb_stream_key || s.fb_stream_key || '').trim();
    if (!key) return ok(res, { valid: false, message: 'No Facebook Stream Key configured' });
    if (key.length < 8 || /\s/.test(key)) {
      return ok(res, { valid: false, message: 'Stream key format looks invalid (too short or contains spaces)' });
    }
    return ok(res, {
      valid: true,
      endpoint: `rtmp://live-api-s.facebook.com:443/rtmp/${key.slice(0, 4)}***`,
      message: 'Stream key format valid; ready for RTMP push',
    });
  }

  if (pathname === '/api/logs' && method === 'GET') {
    const { state } = await loadState();
    const limit = Math.max(1, Math.min(Number(query.get('limit')) || 100, 500));
    return ok(res, (state.logs || []).slice(0, limit));
  }

  return fail(res, 'Not found', 404);
}

module.exports = async function (req, res) {
  try {
    await handler(req, res);
  } catch (err) {
    try { fail(res, (err && err.message) || err, 500); } catch (_) { /* already sent */ }
  }
};
