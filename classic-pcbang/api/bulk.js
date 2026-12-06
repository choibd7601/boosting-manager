// POST /api/bulk  { items: [{ router, id }], action: "enable" | "disable" }
// 라우터는 같은 계정의 요청을 줄 세워 처리하므로 하나씩 차례로 보냅니다.
const { guard, readBody, addLog } = require("../lib/common");
const { routerConf, setDisabled } = require("../lib/routeros");

const MAX_ITEMS = 60;

module.exports = async (req, res) => {
  const who = guard(req, res);
  if (!who) return;
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  let body;
  try { body = await readBody(req); } catch (e) { return res.status(400).json({ error: "bad_json" }); }
  const items = Array.isArray(body.items) ? body.items.slice(0, MAX_ITEMS) : [];
  if (!items.length) return res.status(400).json({ error: "empty" });
  if (!["enable", "disable"].includes(body.action)) return res.status(400).json({ error: "bad_action" });
  const results = [];
  for (const it of items) {
    const conf = routerConf(it.router);
    if (!conf) { results.push({ ...it, ok: false, error: "unknown_router" }); continue; }
    try {
      const peer = await setDisabled(conf, it.id, body.action === "disable");
      results.push({ router: conf.key, id: it.id, ok: true, peer: { ...peer, router: conf.key } });
      await addLog({ who, router: conf.key, peer: peer.name, action: body.action, ok: true, bulk: true });
    } catch (e) {
      results.push({ router: conf.key, id: it.id, ok: false, error: String(e.message || e) });
      await addLog({ who, router: conf.key, peer: it.name || it.id, action: body.action, ok: false, bulk: true, error: String(e.message || e) });
    }
  }
  res.status(200).json({ ok: results.every((r) => r.ok), results });
};
