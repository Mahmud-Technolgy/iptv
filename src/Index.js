// ============================================================
// Movie API — Cloudflare Worker
// ============================================================

// ---------- helpers ----------
const CORS = (env) => ({
  'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
  'Access-Control-Allow-Methods': 'GET,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization',
  'Access-Control-Max-Age': '86400',
});

const json = (data, status, env) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS(env) },
  });

const apiUrl = (env, action, params = {}) => {
  const u = new URL(`${env.SOURCE_BASE}/player_api.php`);
  u.searchParams.set('username', env.SOURCE_USER);
  u.searchParams.set('password', env.SOURCE_PASS);
  u.searchParams.set('action', action);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  }
  return u.toString();
};

const streamHeaders = (env) => ({
  'User-Agent': 'VLC/3.0.18',
  'Referer': env.SOURCE_BASE + '/',
});

// fetch with timeout + retry (idempotent GETs only)
async function fetchRetry(url, opts = {}, tries = 3, timeoutMs = 8000) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { ...opts, signal: ctrl.signal });
      clearTimeout(t);
      if (r.ok || r.status < 500) return r;
      lastErr = new Error(`upstream ${r.status}`);
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(t);
    }
    await new Promise(r => setTimeout(r, 200 * (i + 1)));
  }
  throw lastErr;
}

// ---------- in-memory cache (per-isolate) + edge cache ----------
const mem = new Map(); // key -> { data, ts }
const MEM_TTL = 60_000;

async function cachedJson(env, cacheKey, fetchFn) {
  const hit = mem.get(cacheKey);
  if (hit && Date.now() - hit.ts < MEM_TTL) return hit.data;

  const cache = caches.default;
  const cacheUrl = new Request(`https://cache.local/${cacheKey}`);
  const cached = await cache.match(cacheUrl);
  if (cached) {
    const data = await cached.json();
    mem.set(cacheKey, { data, ts: Date.now() });
    return data;
  }

  const data = await fetchFn();
  mem.set(cacheKey, { data, ts: Date.now() });

  const ttl = parseInt(env.CACHE_TTL || '300', 10);
  const resp = new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
  });
  await cache.put(cacheUrl, resp.clone());
  return data;
}

// ---------- rate limiting (per-IP token bucket in memory) ----------
const buckets = new Map();
function rateLimit(ip, limit = 60, windowMs = 60_000) {
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b || now - b.ts > windowMs) {
    b = { count: 0, ts: now };
    buckets.set(ip, b);
  }
  b.count++;
  if (buckets.size > 10_000) buckets.clear();
  return b.count <= limit;
}

// ---------- main ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS(env) });

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (!rateLimit(ip)) return json({ error: 'rate limited' }, 429, env);

    try {
      if (path === '/api/health') {
        return json({ ok: true, time: Date.now(), env: env.SOURCE_BASE }, 200, env);
      }

      // GET /api/categories
      if (path === '/api/categories') {
        const data = await cachedJson(env, 'cats', async () => {
          const r = await fetchRetry(apiUrl(env, 'get_vod_categories'), { headers: streamHeaders(env) });
          const arr = await r.json();
          return arr.map(c => ({ id: String(c.category_id), name: c.category_name }));
        });
        return json(data, 200, env);
      }

      // GET /api/movies?category=&search=&page=&limit=&sort=
      if (path === '/api/movies') {
        const category = url.searchParams.get('category');
        const search = (url.searchParams.get('search') || '').trim().toLowerCase();
        const page = Math.max(1, parseInt(url.searchParams.get('page') || '1'));
        const limit = Math.min(60, Math.max(1, parseInt(url.searchParams.get('limit') || '24')));
        const sort = url.searchParams.get('sort') || 'added_desc';

        const all = await cachedJson(env, `streams:${category || 'all'}`, async () => {
          const u = apiUrl(env, 'get_vod_streams', category ? { category_id: category } : {});
          const r = await fetchRetry(u, { headers: streamHeaders(env) });
          return await r.json();
        });

        const playable = all.filter(m => ['mp4', 'm3u8'].includes(m.container_extension));

        let filtered = search
          ? playable.filter(m => m.name.toLowerCase().includes(search))
          : playable;

        if (sort === 'name_asc') filtered = [...filtered].sort((a, b) => a.name.localeCompare(b.name));
        else if (sort === 'rating_desc') filtered = [...filtered].sort((a, b) => Number(b.rating) - Number(a.rating));
        else filtered = [...filtered].sort((a, b) => Number(b.added) - Number(a.added));

        const total = filtered.length;
        const start = (page - 1) * limit;
        const items = filtered.slice(start, start + limit).map(m => ({
          id: m.stream_id,
          name: m.name,
          poster: m.stream_icon,
          rating: Number(m.rating) || 0,
          rating5: Number(m.rating_5based) || 0,
          tmdb: m.tmdb,
          trailer: m.trailer || null,
          category: String(m.category_id),
          ext: m.container_extension,
          added: Number(m.added) || 0,
          play_url: `/api/play?id=${m.stream_id}&ext=${m.container_extension}`,
        }));

        return json({
          page, limit, total,
          total_pages: Math.ceil(total / limit),
          sort,
          items,
        }, 200, env);
      }

      // GET /api/movie?id=
      if (path === '/api/movie') {
        const id = url.searchParams.get('id');
        if (!id || !/^\d+$/.test(id)) return json({ error: 'invalid id' }, 400, env);

        const data = await cachedJson(env, `vod:${id}`, async () => {
          const r = await fetchRetry(
            apiUrl(env, 'get_vod_info', { vod_id: id }),
            { headers: streamHeaders(env) }
          );
          const info = await r.json();
          if (info.error) return { error: info.error };
          const m = info.movie_data || {};
          const i = info.info || {};
          return {
            id: Number(id),
            name: m.name,
            poster: m.stream_icon,
            ext: m.container_extension,
            rating: Number(m.rating) || 0,
            tmdb: m.tmdb,
            plot: i.plot || null,
            cast: i.cast || null,
            director: i.director || null,
            genre: i.genre || null,
            release: i.releasedate || null,
            duration: i.duration || null,
            trailer: i.youtube_trailer || null,
            play_url: `/api/play?id=${id}&ext=${m.container_extension}`,
          };
        });

        if (data.error) return json({ error: data.error }, 404, env);
        return json(data, 200, env);
      }

      // GET /api/play?id=&ext=
      if (path === '/api/play') {
        const id = url.searchParams.get('id');
        const ext = url.searchParams.get('ext');
        if (!id || !/^\d+$/.test(id)) return json({ error: 'invalid id' }, 400, env);
        if (!['mp4', 'm3u8', 'mkv'].includes(ext)) return json({ error: 'unsupported ext' }, 400, env);

        const target = `${env.SOURCE_BASE}/movie/${env.SOURCE_USER}/${env.SOURCE_PASS}/${id}.${ext}`;

        const upstreamHeaders = { ...streamHeaders(env) };
        const range = request.headers.get('Range');
        if (range) upstreamHeaders['Range'] = range;

        const r = await fetchRetry(target, { headers: upstreamHeaders }, 2, 15000);
        if (!r.ok) return json({ error: 'upstream error', status: r.status }, 502, env);

        const ct = r.headers.get('content-type') || '';

        // HLS playlist rewriting
        if (ext === 'm3u8' || ct.includes('mpegurl')) {
          const text = await r.text();
          const base = new URL(target);
          const rewritten = text.replace(/^(?!#)(.+?)(\?.*)?$/gm, (match) => {
            const abs = new URL(match, base).href;
            return `/api/proxy?url=${encodeURIComponent(abs)}`;
          });
          return new Response(rewritten, {
            headers: {
              'Content-Type': 'application/vnd.apple.mpegurl',
              'Cache-Control': 'no-cache',
              ...CORS(env),
            },
          });
        }

        // MKV: force download
        if (ext === 'mkv') {
          return new Response(r.body, {
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Disposition': `attachment; filename="${id}.mkv"`,
              'Cache-Control': 'public, max-age=3600',
              ...CORS(env),
            },
          });
        }

        // MP4: stream with range support
        const headers = {
          'Content-Type': ct || 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=3600',
          ...CORS(env),
        };
        if (r.headers.get('content-range')) headers['Content-Range'] = r.headers.get('content-range');
        if (r.headers.get('content-length')) headers['Content-Length'] = r.headers.get('content-length');

        return new Response(r.body, { status: r.status, headers });
      }

      // GET /api/proxy?url=
      if (path === '/api/proxy') {
        const target = url.searchParams.get('url');
        if (!target) return json({ error: 'missing url' }, 400, env);
        let tHost;
        try { tHost = new URL(target).host; } catch { return json({ error: 'bad url' }, 400, env); }
        const allowed = new URL(env.SOURCE_BASE).host;
        if (tHost !== allowed) return json({ error: 'forbidden host' }, 403, env);

        const r = await fetchRetry(target, { headers: streamHeaders(env) }, 2, 15000);
        return new Response(r.body, {
          headers: {
            'Content-Type': r.headers.get('content-type') || 'application/octet-stream',
            'Cache-Control': 'public, max-age=600',
            ...CORS(env),
          },
        });
      }

      return json({ error: 'not found' }, 404, env);
    } catch (e) {
      return json({ error: 'server error', message: e.message }, 500, env);
    }
  },
};
