const SOURCE_BASE = env.SOURCE_BASE;
const SOURCE_USER = env.SOURCE_USER;
const SOURCE_PASS = env.SOURCE_PASS;
const API = (env) =>
  `${env.SOURCE_BASE}/player_api.php?username=${env.SOURCE_USER}&password=${env.SOURCE_PASS}`;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    try {
      // GET /api/categories
      if (path === '/api/categories') {
        const r = await fetch(`${API(env)}&action=get_vod_categories`);
        const data = await r.json();
        return json(data.map(c => ({ id: c.category_id, name: c.category_name })));
      }

      // GET /api/movies?category=1539&search=gandhi&page=1&limit=24
      if (path === '/api/movies') {
        const category = url.searchParams.get('category');
        const search = (url.searchParams.get('search') || '').toLowerCase();
        const page = Math.max(1, parseInt(url.searchParams.get('page') || '1'));
        const limit = Math.min(50, parseInt(url.searchParams.get('limit') || '24'));

        let endpoint = `${API(env)}&action=get_vod_streams`;
        if (category) endpoint += `&category_id=${encodeURIComponent(category)}`;

        const r = await fetch(endpoint);
        const all = await r.json();

        const playable = all.filter(m =>
          ['mp4', 'm3u8'].includes(m.container_extension)
        );

        const filtered = search
          ? playable.filter(m => m.name.toLowerCase().includes(search))
          : playable;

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
          category: m.category_id,
          ext: m.container_extension,
          added: Number(m.added) || 0,
          play_url: `/api/play?id=${m.stream_id}&ext=${m.container_extension}`,
        }));

        return json({ page, limit, total, total_pages: Math.ceil(total / limit), items });
      }

      // GET /api/movie?id=1149804
      if (path === '/api/movie') {
        const id = url.searchParams.get('id');
        if (!id) return json({ error: 'missing id' }, 400);

        const r = await fetch(`${API(env)}&action=get_vod_info&vod_id=${id}`);
        const info = await r.json();
        if (info.error) return json({ error: info.error }, 404);

        const m = info.movie_data || {};
        const infoArr = info.info || {};
        return json({
          id: Number(id),
          name: m.name,
          poster: m.stream_icon,
          ext: m.container_extension,
          rating: Number(m.rating) || 0,
          tmdb: m.tmdb,
          plot: infoArr.plot || null,
          cast: infoArr.cast || null,
          director: infoArr.director || null,
          genre: infoArr.genre || null,
          release: infoArr.releasedate || null,
          duration: infoArr.duration || null,
          trailer: infoArr.youtube_trailer || null,
          play_url: `/api/play?id=${id}&ext=${m.container_extension}`,
        });
      }

      // GET /api/play?id=1149804&ext=mp4
      if (path === '/api/play') {
        const id = url.searchParams.get('id');
        const ext = url.searchParams.get('ext');
        if (!id || !ext) return json({ error: 'missing id or ext' }, 400);
        if (!['mp4', 'm3u8', 'mkv'].includes(ext)) {
          return json({ error: 'unsupported ext' }, 400);
        }

        const target = `${env.SOURCE_BASE}/movie/${env.SOURCE_USER}/${env.SOURCE_PASS}/${id}.${ext}`;
        const r = await fetch(target, {
          headers: {
            'User-Agent': 'VLC/3.0.18',
            'Referer': env.SOURCE_BASE + '/',
          },
        });
        if (!r.ok) return json({ error: 'upstream error', status: r.status }, 502);

        const contentType = r.headers.get('content-type') || '';

        // Rewrite m3u8 playlist so segments also go through the Worker
        if (ext === 'm3u8' || contentType.includes('mpegurl')) {
          let body = await r.text();
          const base = new URL(target);
          body = body.replace(/^(?!#)(.+\.(ts|m4s|key|m3u8))(\?.*)?$/gm, (match) => {
            const abs = new URL(match, base).href;
            return `/api/proxy?url=${encodeURIComponent(abs)}`;
          });
          return new Response(body, {
            headers: {
              'Content-Type': 'application/vnd.apple.mpegurl',
              'Cache-Control': 'no-cache',
              ...CORS,
            },
          });
        }

        // mkv: force download (browsers can't play it inline)
        if (ext === 'mkv') {
          return new Response(r.body, {
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Disposition': `attachment; filename="${id}.mkv"`,
              ...CORS,
            },
          });
        }

        return new Response(r.body, {
          headers: {
            'Content-Type': contentType || 'video/mp4',
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'public, max-age=3600',
            ...CORS,
          },
        });
      }

      // GET /api/proxy?url=... (used for HLS segments)
      if (path === '/api/proxy') {
        const target = url.searchParams.get('url');
        if (!target) return json({ error: 'missing url' }, 400);
        const r = await fetch(target, {
          headers: {
            'User-Agent': 'VLC/3.0.18',
            'Referer': env.SOURCE_BASE + '/',
          },
        });
        return new Response(r.body, {
          headers: {
            'Content-Type': r.headers.get('content-type') || 'application/octet-stream',
            'Access-Control-Allow-Origin': '*',
          },
        });
      }

      // GET /api/health
      if (path === '/api/health') {
        return json({ ok: true, time: Date.now() });
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: 'server error', message: e.message }, 500);
    }
  },
};
