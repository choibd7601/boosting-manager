// 공통: 관리자 비밀번호 확인, Upstash Redis, 작업 기록, 메모(사용자 정보)
const crypto = require("crypto");

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const META_KEY = "cp:meta";
const LOG_KEY = "cp:logs";
const LOG_MAX = 1000;

function hasRedis() {
  return Boolean(REDIS_URL && REDIS_TOKEN);
}

async function redis(cmd) {
  if (!hasRedis()) throw new Error("redis_not_configured");
  const r = await fetch(REDIS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// 통과하면 작업자 이름을 돌려주고, 아니면 응답을 보내고 null
function guard(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) {
    res.status(501).json({ error: "not_configured", missing: ["ADMIN_PASSWORD"] });
    return null;
  }
  if (!safeEqual(req.headers["x-admin-key"], pw)) {
    res.status(401).json({ error: "wrong_password" });
    return null;
  }
  let who = req.headers["x-admin-name"] || "";
  try { who = decodeURIComponent(who); } catch (e) {}
  return String(who).slice(0, 30) || "관리자";
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  let s = "";
  for await (const c of req) s += c;
  return JSON.parse(s || "{}");
}

async function addLog(entry) {
  if (!hasRedis()) return;
  const row = JSON.stringify({ at: new Date().toISOString(), ...entry });
  try {
    await redis(["LPUSH", LOG_KEY, row]);
    await redis(["LTRIM", LOG_KEY, 0, LOG_MAX - 1]);
  } catch (e) {
    // 기록 실패가 시작/정지를 막지 않도록 무시
  }
}

async function readLogs(limit) {
  if (!hasRedis()) return [];
  const rows = (await redis(["LRANGE", LOG_KEY, 0, Math.max(0, (limit || 300) - 1)])) || [];
  return rows.map((r) => { try { return JSON.parse(r); } catch (e) { return null; } }).filter(Boolean);
}

async function readAllMeta() {
  if (!hasRedis()) return {};
  const flat = (await redis(["HGETALL", META_KEY])) || [];
  const out = {};
  for (let i = 0; i + 1 < flat.length; i += 2) {
    try { out[flat[i]] = JSON.parse(flat[i + 1]); } catch (e) {}
  }
  return out;
}

const META_FIELDS = {
  user: "s", phone: "s", depositor: "s", group: "s", model: "s", memo: "s",
  fee: "n", expiresAt: "d", paid: "b", cash: "b", sms: "b", tester: "b",
};

function cleanMeta(input) {
  const out = {};
  for (const [k, t] of Object.entries(META_FIELDS)) {
    if (!(k in (input || {}))) continue;
    const v = input[k];
    if (t === "s") out[k] = String(v == null ? "" : v).slice(0, 200);
    else if (t === "n") out[k] = v === "" || v == null ? null : Math.max(0, Math.round(Number(String(v).replace(/[^0-9.-]/g, "")) || 0));
    else if (t === "b") out[k] = Boolean(v);
    else if (t === "d") out[k] = /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null;
  }
  return out;
}

async function saveMeta(key, patch, who) {
  const prevRaw = await redis(["HGET", META_KEY, key]);
  let prev = {};
  try { prev = prevRaw ? JSON.parse(prevRaw) : {}; } catch (e) {}
  const next = { ...prev, ...cleanMeta(patch), updatedAt: new Date().toISOString(), updatedBy: who };
  await redis(["HSET", META_KEY, key, JSON.stringify(next)]);
  return next;
}

// 한국 시간 기준 오늘 (YYYY-MM-DD)
function todayKST() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

module.exports = { META_FIELDS, hasRedis, redis, guard, readBody, addLog, readLogs, readAllMeta, saveMeta, todayKST };
