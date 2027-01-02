const crypto = require("crypto");

const ID_REGEX = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const MAX_PAYLOAD_BYTES = 100000;
const NEW_ID_RL_PREFIX = "plan_rl:";
const NEW_ID_RL_MAX_PER_DAY = 10;
const NEW_ID_RL_TTL_SECONDS = 60 * 60 * 24; // 24 hours

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) return fwd.split(",")[0].trim();
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

function getKeyPrefix(game) {
  return String(game || "").toLowerCase() === "wuwa" ? "wuwa_plan:" : "hsr_plan:";
}

function getRedisConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
  return { url: url.replace(/\/+$/, ""), token };
}

function normalizeId(raw) {
  return String(raw || "").trim().toLowerCase();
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

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  const config = getRedisConfig();
  if (!config.url || !config.token) {
    return res.status(500).json({
      error: "Save ID database is not connected yet. Add Upstash Redis in Vercel Storage."
    });
  }

  if (req.method === "GET") {
    const id = normalizeId(req.query && req.query.id);
    const keyPrefix = getKeyPrefix(req.query && req.query.game);
    if (!ID_REGEX.test(id)) {
      return res.status(400).json({
        error: "Use a 2–40 character ID with letters, numbers, dashes, or underscores."
      });
    }

    try {
      const raw = await redisCommand(config, ["GET", keyPrefix + id]);
      if (raw === null || raw === undefined) {
        return res.status(404).json({ error: `No saved plan found for "${id}".` });
      }
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      return res.status(200).json({
        id,
        updatedAt: parsed.updatedAt || null,
        state: parsed.state
      });
    } catch (err) {
      return res.status(500).json({ error: "Failed to load saved plan. Try again in a moment." });
    }
  }

  if (req.method === "POST") {
    let body = req.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch (e) {
        return res.status(400).json({ error: "Invalid JSON body." });
      }
    }

    const id = normalizeId(body && body.id);
    const state = body && body.state;
    const keyPrefix = getKeyPrefix(body && body.game);

    if (!ID_REGEX.test(id)) {
      return res.status(400).json({
        error: "Use a 2–40 character ID with letters, numbers, dashes, or underscores."
      });
    }
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      return res.status(400).json({ error: "Missing plan data to save." });
    }

    const serialized = JSON.stringify({ updatedAt: Date.now(), state });
    if (Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES) {
      return res.status(413).json({ error: "Plan data is too large to save." });
    }

    try {
      const targetKey = keyPrefix + id;
      const alreadyExists = Number(await redisCommand(config, ["EXISTS", targetKey])) === 1;
      if (!alreadyExists) {
        const ipHash = crypto
          .createHash("sha256")
          .update(getClientIp(req))
          .digest("hex")
          .slice(0, 16);
        const dayBucket = new Date().toISOString().slice(0, 10);
        const rlKey = `${NEW_ID_RL_PREFIX}${ipHash}:${dayBucket}`;
        const count = Number(await redisCommand(config, ["INCR", rlKey]));
        if (count === 1) {
          await redisCommand(config, ["EXPIRE", rlKey, NEW_ID_RL_TTL_SECONDS]);
        }
        if (count > NEW_ID_RL_MAX_PER_DAY) {
          return res.status(429).json({
            error: "Daily limit reached: you can create up to 10 new Save IDs per day. Updating existing IDs is unlimited."
          });
        }
      }

      await redisCommand(config, ["SET", targetKey, serialized]);
      const parsed = JSON.parse(serialized);
      return res.status(200).json({
        ok: true,
        id,
        updatedAt: parsed.updatedAt
      });
    } catch (err) {
      return res.status(500).json({ error: "Failed to save plan. Try again in a moment." });
    }
  }

  res.setHeader("Allow", "GET, POST");
  return res.status(405).json({ error: "Method not allowed." });
};
