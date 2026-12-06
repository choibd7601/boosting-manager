// POST /api/meta  { router: "a", name: "peer61", meta: { user, phone, ... } }
// 사용자 정보는 이 페이지의 저장소(Redis)에만 저장하고 라우터에는 쓰지 않습니다.
const { guard, readBody, saveMeta, addLog, hasRedis, META_FIELDS } = require("../lib/common");
const { routerConf } = require("../lib/routeros");

module.exports = async (req, res) => {
  const who = guard(req, res);
  if (!who) return;
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  if (!hasRedis()) return res.status(501).json({ error: "not_configured", missing: ["Redis"] });
  let body;
  try { body = await readBody(req); } catch (e) { return res.status(400).json({ error: "bad_json" }); }
  const conf = routerConf(body.router);
  const name = String(body.name || "");
  if (!conf || !/^[\w.-]{1,40}$/.test(name)) return res.status(400).json({ error: "bad_target" });
  try {
    const meta = await saveMeta(`${conf.key}:${name}`, body.meta || {}, who);
    if (body.log !== false) await addLog({ who, router: conf.key, peer: name, action: "meta", ok: true, fields: Object.keys(body.meta || {}).filter((k) => k in META_FIELDS) });
    res.status(200).json({ ok: true, meta });
  } catch (e) {
    res.status(500).json({ error: "storage", detail: String(e.message || e) });
  }
};
