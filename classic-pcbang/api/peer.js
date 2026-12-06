// POST /api/peer  { router: "a", id: "*1A", action: "enable" | "disable" }
const { guard, readBody, addLog } = require("../lib/common");
const { routerConf, setDisabled } = require("../lib/routeros");

module.exports = async (req, res) => {
  const who = guard(req, res);
  if (!who) return;
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  let body;
  try { body = await readBody(req); } catch (e) { return res.status(400).json({ error: "bad_json" }); }
  const conf = routerConf(body.router);
  if (!conf) return res.status(400).json({ error: "unknown_router" });
  if (!["enable", "disable"].includes(body.action)) return res.status(400).json({ error: "bad_action" });
  try {
    const peer = await setDisabled(conf, body.id, body.action === "disable");
    await addLog({ who, router: conf.key, peer: peer.name, action: body.action, ok: true });
    res.status(200).json({ ok: true, peer: { ...peer, router: conf.key } });
  } catch (e) {
    await addLog({ who, router: conf.key, peer: body.name || body.id, action: body.action, ok: false, error: String(e.message || e) });
    res.status(e.status && e.status < 500 ? e.status : 502).json({ error: String(e.message || e) });
  }
};
