const crypto = require("crypto");

const SHARE_ID_REGEX = /^[a-z0-9]{6,16}$/;
const SHARE_PREFIX = "hsr_share:";
const SHARE_HASH_PREFIX = "hsr_share_hash:";
const SHARE_RL_PREFIX = "hsr_share_rl:";
const SHARE_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
const SHARE_RL_WINDOW_SECONDS = 60 * 10; // 10 minutes
const SHARE_RL_MAX_NEW = 15; // max new unique snapshots per IP per 10 minutes
const MAX_SHARE_BYTES = 850000;

function canonicalJson(val) {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return "[" + val.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(val).sort();
  return "{" + keys.map(k => JSON.stringify(k) + ":" + canonicalJson(val[k])).join(",") + "}";
}

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) return fwd.split(",")[0].trim();
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

function getRedisConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
  return { url: url.replace(/\/+$/, ""), token };
}

async function redisCommand(config, command) {
  const resp = await fetch(config.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(command)
  });

  const data = await resp.json().catch(() => null);
  if (!resp.ok || !data || data.error) {
    throw new Error((data && data.error) || `Redis HTTP ${resp.status}`);
  }
  return data.result;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function getOrigin(req) {
  const proto = (req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
  const host = (req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  return host ? `${proto}://${host}` : "";
}

function makeShareId() {
  const chars = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) out += chars[bytes[i] % chars.length];
  return out;
}

function parseImageDataUrl(dataUrl) {
  if (typeof dataUrl !== "string") return null;
  const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return null;
  return { mime: match[1], base64: match[2] };
}

module.exports = async function handler(req, res) {
  const config = getRedisConfig();
  if (!config.url || !config.token) {
    return res.status(500).json({
      error: "Share database is not connected yet. Add Upstash Redis in Vercel Storage."
    });
  }

  if (req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    let body = req.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch (e) {
        return res.status(400).json({ error: "Invalid JSON body." });
      }
    }

    const state = body && body.state;
    const game = body && String(body.game || "").toLowerCase() === "wuwa" ? "wuwa" : "hsr";
    const summary = (body && typeof body.summary === "object" && body.summary) || {};
    const imgInfo = parseImageDataUrl(body && body.imgDataUrl);

    if (!state || typeof state !== "object" || Array.isArray(state)) {
      return res.status(400).json({ error: "Missing plan data to share." });
    }
    if (!imgInfo) {
      return res.status(400).json({ error: "Missing or invalid preview image." });
    }

    const origin = getOrigin(req);
    const planHash = crypto
      .createHash("sha256")
      .update(canonicalJson({ game, state }))
      .digest("hex")
      .slice(0, 24);
    const hashKey = SHARE_HASH_PREFIX + planHash;

    try {
      const existingId = await redisCommand(config, ["GET", hashKey]);
      if (existingId && SHARE_ID_REGEX.test(String(existingId))) {
        const exists = await redisCommand(config, ["EXISTS", SHARE_PREFIX + existingId]);
        if (Number(exists) === 1) {
          return res.status(200).json({
            ok: true,
            id: existingId,
            reused: true,
            url: origin ? `${origin}/share/${existingId}` : `/share/${existingId}`
          });
        }
      }

      const ipHash = crypto
        .createHash("sha256")
        .update(getClientIp(req))
        .digest("hex")
        .slice(0, 16);
      const rlKey = SHARE_RL_PREFIX + ipHash;
      const rlCount = Number(await redisCommand(config, ["INCR", rlKey]));
      if (rlCount === 1) {
        await redisCommand(config, ["EXPIRE", rlKey, SHARE_RL_WINDOW_SECONDS]);
      }
      if (rlCount > SHARE_RL_MAX_NEW) {
        return res.status(429).json({
          error: "Too many new share links created. Try again in a few minutes."
        });
      }

      const defaultTitle = game === "wuwa" ? "WuWa Convene Planner" : "HSR Warp Planner";
      const defaultDesc = game === "wuwa" ? "Shared Wuthering Waves convene plan." : "Shared Honkai: Star Rail warp plan.";
      const title = String(summary.title || defaultTitle).slice(0, 120);
      const description = String(summary.description || defaultDesc).slice(0, 300);

      const id = makeShareId();
      const record = {
        createdAt: Date.now(),
        game,
        title,
        description,
        mime: imgInfo.mime,
        imgB64: imgInfo.base64,
        state
      };

      const serialized = JSON.stringify(record);
      if (Buffer.byteLength(serialized, "utf8") > MAX_SHARE_BYTES) {
        return res.status(413).json({ error: "Shared plan snapshot is too large." });
      }

      await redisCommand(config, ["SET", SHARE_PREFIX + id, serialized, "EX", SHARE_TTL_SECONDS]);
      await redisCommand(config, ["SET", hashKey, id, "EX", SHARE_TTL_SECONDS]);
      return res.status(200).json({
        ok: true,
        id,
        url: origin ? `${origin}/share/${id}` : `/share/${id}`
      });
    } catch (err) {
      return res.status(500).json({ error: "Failed to create share link. Try again in a moment." });
    }
  }

  if (req.method === "GET") {
    const id = String((req.query && req.query.id) || "").trim().toLowerCase();
    const wantImg = req.query && req.query.img === "1";
    const wantJson = req.query && req.query.json === "1";

    if (!SHARE_ID_REGEX.test(id)) {
      if (wantJson) return res.status(400).json({ error: "Invalid share link." });
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.status(404).send("<!doctype html><html><body style='background:#09090b;color:#f4f4f5;font-family:sans-serif;padding:32px;text-align:center'>Invalid share link.</body></html>");
    }

    let record = null;
    try {
      const raw = await redisCommand(config, ["GET", SHARE_PREFIX + id]);
      if (raw !== null && raw !== undefined) {
        record = typeof raw === "string" ? JSON.parse(raw) : raw;
      }
    } catch (err) {
      if (wantJson) return res.status(500).json({ error: "Failed to load shared plan." });
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.status(500).send("<!doctype html><html><body style='background:#09090b;color:#f4f4f5;font-family:sans-serif;padding:32px;text-align:center'>Could not load shared plan.</body></html>");
    }

    if (!record) {
      if (wantJson) return res.status(404).json({ error: "This share link has expired or does not exist." });
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.status(404).send("<!doctype html><html><body style='background:#09090b;color:#f4f4f5;font-family:sans-serif;padding:32px;text-align:center'>This share link has expired or does not exist. <a href='/' style='color:#fff'>Open planner</a></body></html>");
    }

    if (wantImg) {
      if (!record.imgB64 || !record.mime) {
        return res.status(404).send("Image not found");
      }
      const buf = Buffer.from(record.imgB64, "base64");
      res.setHeader("Content-Type", record.mime);
      res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=86400");
      return res.status(200).send(buf);
    }

    if (wantJson) {
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({
        id,
        createdAt: record.createdAt || null,
        title: record.title || "HSR Warp Planner",
        description: record.description || "",
        state: record.state
      });
    }

    // HTML response with dynamic Open Graph / Twitter tags for Discord embeds + instant browser redirect
    const isWuwa = record.game === "wuwa";
    const origin = getOrigin(req);
    const pageUrl = origin ? `${origin}/share/${id}` : `/share/${id}`;
    const imgUrl = origin ? `${origin}/api/share?id=${id}&img=1` : `/api/share?id=${id}&img=1`;
    const targetUrl = isWuwa ? `/wuwa?share=${encodeURIComponent(id)}` : `/hsr?share=${encodeURIComponent(id)}`;
    const siteName = isWuwa ? "WuWa Convene Planner" : "HSR Warp Planner";
    const title = escapeHtml(record.title || siteName);
    const description = escapeHtml(record.description || (isWuwa ? "Shared Wuthering Waves convene plan." : "Shared Honkai: Star Rail warp plan."));

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300, s-maxage=300");
    return res.status(200).send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="${escapeHtml(siteName)}" />
  <meta property="og:title" content="${title}" />
  <meta property="og:description" content="${description}" />
  <meta property="og:url" content="${escapeHtml(pageUrl)}" />
  <meta property="og:image" content="${escapeHtml(imgUrl)}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${title}" />
  <meta name="twitter:description" content="${description}" />
  <meta name="twitter:image" content="${escapeHtml(imgUrl)}" />
  <meta name="theme-color" content="#09090b" />
  <script>location.replace(${JSON.stringify(targetUrl)});</script>
</head>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#09090b;color:#f4f4f5;font-family:ui-sans-serif,-apple-system,Segoe UI,Roboto,sans-serif;">
  <div style="text-align:center;padding:24px;">
    <div style="font-size:15px;font-weight:600;margin-bottom:8px;">Opening shared plan&hellip;</div>
    <a href="${escapeHtml(targetUrl)}" style="color:#9ca3af;font-size:13px;">Click here if you are not redirected</a>
  </div>
</body>
</html>`);
  }

  res.setHeader("Allow", "GET, POST");
  return res.status(405).json({ error: "Method not allowed." });
};
