
import os
import re
from urllib.parse import urljoin, quote
from flask import Flask, request, jsonify, Response, stream_with_context
import requests

app = Flask(__name__)

SOURCE_BASE = os.environ.get("SOURCE_BASE", "http://line.lion-8k-premium.xyz:80")
SOURCE_USER = os.environ.get("SOURCE_USER", "277fa900")
SOURCE_PASS = os.environ.get("SOURCE_PASS", "265f66c5")
SOURCE_HOST = SOURCE_BASE.split("//", 1)[-1].split("/", 1)[0]

HEADERS = {
    "User-Agent": "VLC/3.0.18",
    "Referer": SOURCE_BASE + "/",
}


def api_url(action, **params):
    p = {"username": SOURCE_USER, "password": SOURCE_PASS, "action": action}
    p.update({k: v for k, v in params.items() if v not in (None, "")})
    return f"{SOURCE_BASE}/player_api.php", p


@app.after_request
def cors(resp):
    resp.headers["Access-Control-Allow-Origin"] = os.environ.get("ALLOWED_ORIGIN", "*")
    resp.headers["Access-Control-Allow-Methods"] = "GET,OPTIONS"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
    return resp


@app.route("/api/health")
def health():
    return jsonify(ok=True, time=__import__("time").time())


@app.route("/api/categories")
def categories():
    url, params = api_url("get_vod_categories")
    r = requests.get(url, params=params, headers=HEADERS, timeout=15)
    arr = r.json()
    return jsonify([{"id": str(c["category_id"]), "name": c["category_name"]} for c in arr])


@app.route("/api/movies")
def movies():
    category = request.args.get("category")
    search = (request.args.get("search") or "").lower()
    page = max(1, int(request.args.get("page", 1)))
    limit = min(60, max(1, int(request.args.get("limit", 24))))

    params = {}
    if category:
        params["category_id"] = category
    url, p = api_url("get_vod_streams", **params)
    r = requests.get(url, params=p, headers=HEADERS, timeout=30)
    all_items = r.json()

    playable = [m for m in all_items if m.get("container_extension") in ("mp4", "m3u8")]
    if search:
        playable = [m for m in playable if search in m.get("name", "").lower()]

    total = len(playable)
    start = (page - 1) * limit
    items = []
    for m in playable[start:start + limit]:
        items.append({
            "id": m["stream_id"],
            "name": m["name"],
            "poster": m.get("stream_icon"),
            "rating": float(m.get("rating") or 0),
            "rating5": float(m.get("rating_5based") or 0),
            "tmdb": m.get("tmdb"),
            "trailer": m.get("trailer") or None,
            "category": str(m.get("category_id")),
            "ext": m["container_extension"],
            "added": int(m.get("added") or 0),
            "play_url": f"/api/play?id={m['stream_id']}&ext={m['container_extension']}",
        })

    return jsonify({
        "page": page, "limit": limit, "total": total,
        "total_pages": (total + limit - 1) // limit,
        "items": items,
    })


@app.route("/api/movie")
def movie():
    mid = request.args.get("id", "")
    if not mid.isdigit():
        return jsonify(error="invalid id"), 400

    url, p = api_url("get_vod_info", vod_id=mid)
    r = requests.get(url, params=p, headers=HEADERS, timeout=15)
    info = r.json()
    if info.get("error"):
        return jsonify(error=info["error"]), 404

    m = info.get("movie_data") or {}
    i = info.get("info") or {}
    return jsonify({
        "id": int(mid),
        "name": m.get("name"),
        "poster": m.get("stream_icon"),
        "ext": m.get("container_extension"),
        "rating": float(m.get("rating") or 0),
        "tmdb": m.get("tmdb"),
        "plot": i.get("plot"),
        "cast": i.get("cast"),
        "director": i.get("director"),
        "genre": i.get("genre"),
        "release": i.get("releasedate"),
        "duration": i.get("duration"),
        "trailer": i.get("youtube_trailer"),
        "play_url": f"/api/play?id={mid}&ext={m.get('container_extension')}",
    })


@app.route("/api/play")
def play():
    mid = request.args.get("id", "")
    ext = request.args.get("ext", "")
    if not mid.isdigit():
        return jsonify(error="invalid id"), 400
    if ext not in ("mp4", "m3u8", "mkv"):
        return jsonify(error="unsupported ext"), 400

    target = f"{SOURCE_BASE}/movie/{SOURCE_USER}/{SOURCE_PASS}/{mid}.{ext}"
    h = dict(HEADERS)
    if request.headers.get("Range"):
        h["Range"] = request.headers["Range"]

    upstream = requests.get(target, headers=h, stream=True, timeout=30)

    ct = upstream.headers.get("Content-Type", "")
    if ext == "m3u8" or "mpegurl" in ct:
        text = upstream.text
        def fix(m):
            if m.group(0).startswith("#"):
                return m.group(0)
            abs_url = urljoin(target, m.group(0))
            return f"/api/proxy?url={quote(abs_url, safe='')}"
        rewritten = re.sub(r"^[^#].+$", fix, text, flags=re.M)
        return Response(rewritten,
                        content_type="application/vnd.apple.mpegurl",
                        headers={"Cache-Control": "no-cache"})

    if ext == "mkv":
        return Response(
            stream_with_context(upstream.iter_content(chunk_size=64 * 1024)),
            content_type="application/octet-stream",
            headers={"Content-Disposition": f'attachment; filename="{mid}.mkv"'},
        )

    out_headers = {"Accept-Ranges": "bytes"}
    if upstream.headers.get("Content-Length"):
        out_headers["Content-Length"] = upstream.headers["Content-Length"]
    if upstream.headers.get("Content-Range"):
        out_headers["Content-Range"] = upstream.headers["Content-Range"]

    return Response(
        stream_with_context(upstream.iter_content(chunk_size=64 * 1024)),
        status=upstream.status_code,
        content_type=ct or "video/mp4",
        headers=out_headers,
    )


@app.route("/api/proxy")
def proxy():
    target = request.args.get("url", "")
    if not target:
        return jsonify(error="missing url"), 400
    if SOURCE_HOST not in target:
        return jsonify(error="forbidden host"), 403
    r = requests.get(target, headers=HEADERS, stream=True, timeout=30)
    return Response(
        stream_with_context(r.iter_content(chunk_size=64 * 1024)),
        content_type=r.headers.get("Content-Type", "application/octet-stream"),
    )


@app.route("/")
def index():
    return jsonify({
        "name": "movie-api",
        "endpoints": [
            "/api/health",
            "/api/categories",
            "/api/movies?page=1&limit=24",
            "/api/movie?id=1149803",
            "/api/play?id=1149803&ext=mp4",
        ],
    })


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    app.run(host="0.0.0.0", port=port)
