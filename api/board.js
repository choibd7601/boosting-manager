// 고밥육성관리 현황판 저장 API
// 버셀 Storage에서 Upstash Redis를 연결하면 KV_REST_API_URL / KV_REST_API_TOKEN 이 자동으로 들어옵니다.
// BOARD_PASSWORD 환경변수에 현황판 비밀번호를 넣어 주세요.
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const PASSWORD = process.env.BOARD_PASSWORD;
const KEYS = { board: "gobap:board", notes: "gobap:notes", staff: "gobap:staff", ledger: "gobap:ledger", pages: "gobap:ledger-pages", expense: "gobap:expense", daily: "gobap:daily", close: "gobap:daily-close", trash: "gobap:board-trash" };

async function redis(cmd) {
  const r = await fetch(URL_, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  let s = "";
  for await (const c of req) s += c;
  return JSON.parse(s || "{}");
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!URL_ || !TOKEN || !PASSWORD) {
    const missing = [];
    if (!URL_ || !TOKEN) missing.push("Redis");
    if (!PASSWORD) missing.push("BOARD_PASSWORD");
    return res.status(501).json({ error: "not_configured", missing });
  }
  if (req.headers["x-board-key"] !== PASSWORD) {
    return res.status(401).json({ error: "wrong_password" });
  }
  const kind = (req.query && req.query.kind) || "board";
  // 고객·게시판·직원을 한 번에 (요청 수를 줄여 빠르게)
  if (kind === "all" && req.method === "GET") {
    try {
      const parse = flat => { const out = []; for (let i = 1; i < (flat || []).length; i += 2) { try { out.push(JSON.parse(flat[i])); } catch (e) {} } return out; };
      const [b, n, st] = await Promise.all([KEYS.board, KEYS.notes, KEYS.staff].map(k => redis(["HGETALL", k])));
      return res.status(200).json({ customers: parse(b), notes: parse(n), staff: parse(st) });
    } catch (e) {
      return res.status(500).json({ error: "storage", detail: String(e.message || e) });
    }
  }
  const KEY = KEYS[kind];
  if (!KEY) return res.status(400).json({ error: "kind" });
  try {
    if (req.method === "GET") {
      const flat = (await redis(["HGETALL", KEY])) || [];
      const customers = [];
      for (let i = 1; i < flat.length; i += 2) {
        try { customers.push(JSON.parse(flat[i])); } catch (e) {}
      }
      return res.status(200).json({ customers, items: customers });
    }
    if (req.method === "POST") {
      const body = await readBody(req);
      const list = body.items || body.customers || (body.customer ? [body.customer] : []);
      if (!list.length) return res.status(400).json({ error: "empty" });
      const cmd = ["HSET", KEY];
      // 정산 장부: merge=1 이면 기존 항목(메모 등)에 덮어쓰기
      const merge = kind === "ledger" && req.query && req.query.merge;
      for (let c of list) {
        if (!c || !c.id) continue;
        if (merge) {
          let old = null;
          try { old = JSON.parse((await redis(["HGET", KEY, String(c.id)])) || "null"); } catch (e) {}
          if (old) c = Object.assign({}, old, c, { memo: c.memo || old.memo || "" });
        }
        cmd.push(String(c.id), JSON.stringify(c));
      }
      if (cmd.length < 4) return res.status(400).json({ error: "empty" });
      await redis(cmd);
      return res.status(200).json({ ok: true });
    }
    if (req.method === "DELETE") {
      const id = req.query && req.query.id;
      if (!id) return res.status(400).json({ error: "no_id" });
      await redis(["HDEL", KEY, String(id)]);
      return res.status(200).json({ ok: true });
    }
    return res.status(405).json({ error: "method" });
  } catch (e) {
    return res.status(500).json({ error: "storage", detail: String(e.message || e) });
  }
};
