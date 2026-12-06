// GET /api/peers  두 라우터의 피어 목록 + 메모를 합쳐서 돌려줍니다.
const { guard, readAllMeta, hasRedis } = require("../lib/common");
const { allRouters, listPeers, missingRouterEnv } = require("../lib/routeros");

module.exports = async (req, res) => {
  if (!guard(req, res)) return;
  if (req.method !== "GET") return res.status(405).json({ error: "method" });
  const routers = allRouters();
  let meta = {};
  let metaError = null;
  try { meta = await readAllMeta(); } catch (e) { metaError = String(e.message || e); }
  const out = await Promise.all(routers.map(async (r) => {
    const base = { key: r.key, name: r.name, iface: r.iface, range: r.range };
    try {
      const peers = (await listPeers(r)).map((p) => ({ ...p, router: r.key, meta: meta[`${r.key}:${p.name}`] || {} }));
      return { ...base, ok: true, peers };
    } catch (e) {
      return { ...base, ok: false, error: String(e.message || e), peers: [] };
    }
  }));
  res.status(200).json({
    now: new Date().toISOString(),
    routers: out,
    storage: hasRedis() ? (metaError ? "error" : "ok") : "missing",
    metaError,
    missing: missingRouterEnv(),
  });
};
