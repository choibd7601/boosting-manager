// 미크로틱 RouterOS v7 REST API 호출 (WireGuard 피어 조회 / 시작 / 정지)
//
// 라우터마다 아래 환경변수를 넣습니다. (X = A 또는 B)
//   ROUTER_X_URL          https://14.56.44.252:8443   (www-ssl 주소)
//   ROUTER_X_USER         REST 전용 계정
//   ROUTER_X_PASS         비밀번호
//   ROUTER_X_IFACE        WireGuard 인터페이스 (기본 wg0)
//   ROUTER_X_RANGE        이 페이지에서 보여줄 피어 번호 범위 (A 기본 61-100, B 기본 150-200)
//   ROUTER_X_NAME         메뉴에 보일 회선 이름 (기본 "A 회선")
//   ROUTER_X_FINGERPRINT  라우터 인증서 SHA-256 지문. 자체 서명 인증서일 때 필수.
//                         비워 두면 /api/health 가 라우터가 보낸 지문을 알려 줍니다.
const tls = require("tls");
const http = require("http");
const https = require("https");
const net = require("net");

const KEYS = ["a", "b"];
const DEFAULT_RANGE = { a: "61-100", b: "150-200" };
const TIMEOUT_MS = 15000;

function parseRange(s) {
  const m = String(s || "").match(/^\s*(\d+)\s*-\s*(\d+)\s*$/);
  if (!m) return null;
  const lo = Number(m[1]), hi = Number(m[2]);
  return lo <= hi ? [lo, hi] : [hi, lo];
}

function normFp(s) {
  return String(s || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
}

function routerConf(key) {
  key = String(key || "").toLowerCase();
  if (!KEYS.includes(key)) return null;
  const K = key.toUpperCase();
  const env = (n) => process.env[`ROUTER_${K}_${n}`];
  if (!env("URL")) return null;
  return {
    key,
    name: env("NAME") || `${K} 회선`,
    url: env("URL").replace(/\/+$/, ""),
    user: env("USER") || "",
    pass: env("PASS") || "",
    iface: env("IFACE") || "wg0",
    range: parseRange(env("RANGE") || DEFAULT_RANGE[key]) || parseRange(DEFAULT_RANGE[key]),
    fingerprint: normFp(env("FINGERPRINT")),
  };
}

function allRouters() {
  return KEYS.map(routerConf).filter(Boolean);
}

function missingRouterEnv() {
  const out = [];
  for (const key of KEYS) {
    const K = key.toUpperCase();
    for (const n of ["URL", "USER", "PASS"]) {
      if (!process.env[`ROUTER_${K}_${n}`]) out.push(`ROUTER_${K}_${n}`);
    }
  }
  return out;
}

// 라우터 인증서 지문을 먼저 확인한 다음에만 계정 정보를 보냅니다.
function pinnedSocket(u, fingerprint) {
  return new Promise((resolve, reject) => {
    const host = u.hostname;
    const s = tls.connect({
      host,
      port: Number(u.port || 443),
      rejectUnauthorized: false,
      servername: net.isIP(host) ? undefined : host,
    });
    const timer = setTimeout(() => { s.destroy(); reject(new Error("timeout")); }, TIMEOUT_MS);
    s.once("secureConnect", () => {
      clearTimeout(timer);
      const cert = s.getPeerCertificate();
      const got = normFp(cert && cert.fingerprint256);
      if (got !== fingerprint) {
        s.destroy();
        const e = new Error("cert_mismatch");
        e.observed = got;
        return reject(e);
      }
      resolve(s);
    });
    s.once("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

// 지문 없이 라우터가 보낸 인증서 지문만 읽어 옵니다 (계정 정보는 보내지 않음).
function observeFingerprint(conf) {
  const u = new URL(conf.url);
  return new Promise((resolve) => {
    const host = u.hostname;
    const s = tls.connect({
      host,
      port: Number(u.port || 443),
      rejectUnauthorized: false,
      servername: net.isIP(host) ? undefined : host,
    });
    const timer = setTimeout(() => { s.destroy(); resolve(null); }, TIMEOUT_MS);
    s.once("secureConnect", () => {
      clearTimeout(timer);
      const c = s.getPeerCertificate();
      s.end();
      resolve(c && c.fingerprint256 ? c.fingerprint256 : null);
    });
    s.once("error", () => { clearTimeout(timer); resolve(null); });
  });
}

async function rest(conf, method, path, body) {
  const u = new URL(conf.url + "/rest" + path);
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers = {
    Authorization: "Basic " + Buffer.from(`${conf.user}:${conf.pass}`).toString("base64"),
    Accept: "application/json",
  };
  if (payload) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = payload.length;
  }
  const opts = { method, hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, headers, agent: false };

  let mod = https;
  if (u.protocol === "http:") {
    mod = http; // 시험용. 실제 라우터는 HTTPS만 쓰세요.
  } else if (conf.fingerprint) {
    const sock = await pinnedSocket(u, conf.fingerprint);
    mod = http;
    delete opts.agent; // agent 가 있으면 createConnection 이 무시됩니다
    opts.createConnection = () => sock;
  }

  return new Promise((resolve, reject) => {
    const req = mod.request(opts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
        if (res.statusCode >= 400) {
          const msg = (data && (data.detail || data.message)) || `HTTP ${res.statusCode}`;
          const err = new Error(msg);
          err.status = res.statusCode;
          return reject(err);
        }
        resolve(data);
      });
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// "1w2d3h4m5s", "1m5s", "500ms", "00:01:05" → 초
function parseDuration(s) {
  if (s === undefined || s === null || s === "") return null;
  s = String(s).trim();
  const hms = s.match(/^(?:(\d+)d\s*)?(\d+):(\d+):(\d+)/);
  if (hms) return (Number(hms[1] || 0) * 86400) + Number(hms[2]) * 3600 + Number(hms[3]) * 60 + Number(hms[4]);
  const units = { w: 604800, d: 86400, h: 3600, m: 60, s: 1, ms: 0.001 };
  let total = 0, found = false;
  const re = /(\d+(?:\.\d+)?)(ms|w|d|h|m|s)/g;
  let m;
  while ((m = re.exec(s))) { total += Number(m[1]) * units[m[2]]; found = true; }
  return found ? Math.floor(total) : null;
}

function peerNumber(p) {
  const src = `${p.name || ""} ${p.comment || ""}`;
  const m = src.match(/peer\s*0*(\d+)/i);
  return m ? Number(m[1]) : null;
}

function toBool(v) {
  return v === true || v === "true" || v === "yes";
}

function shapePeer(p) {
  return {
    id: p[".id"],
    name: p.name || p.comment || p[".id"],
    num: peerNumber(p),
    comment: p.comment || "",
    publicKey: p["public-key"] || "",
    allowedAddress: p["allowed-address"] || "",
    disabled: toBool(p.disabled),
    handshake: parseDuration(p["last-handshake"]),
    endpoint: p["current-endpoint-address"] || "",
    endpointPort: p["current-endpoint-port"] || "",
    rx: Number(p.rx || 0),
    tx: Number(p.tx || 0),
  };
}

function inRange(conf, peer) {
  return peer.num !== null && peer.num >= conf.range[0] && peer.num <= conf.range[1];
}

async function rawPeers(conf) {
  const list = await rest(conf, "GET", "/interface/wireguard/peers");
  return (Array.isArray(list) ? list : []).filter((p) => (p.interface || "") === conf.iface);
}

async function listPeers(conf) {
  return (await rawPeers(conf)).map(shapePeer).filter((p) => inRange(conf, p)).sort((a, b) => a.num - b.num);
}

const ID_RE = /^\*[0-9A-Fa-f]+$/;

// 이 페이지가 맡은 범위의 피어인지 확인한 뒤 원본 레코드를 돌려줍니다.
async function findManagedPeer(conf, id) {
  if (!ID_RE.test(String(id || ""))) {
    const e = new Error("bad_id"); e.status = 400; throw e;
  }
  const raw = (await rawPeers(conf)).find((p) => p[".id"] === id);
  if (!raw || !inRange(conf, shapePeer(raw))) {
    const e = new Error("peer_not_managed"); e.status = 404; throw e;
  }
  return raw;
}

// RouterOS 7.24.x 에서 disable → enable 한 피어가 통신을 못 하는 문제가 보고되어 있어,
// 시작할 때 responder 값을 한 번 바꿨다 되돌립니다. WG_ENABLE_FIX=0 이면 끕니다.
async function setDisabled(conf, id, disabled) {
  const raw = await findManagedPeer(conf, id);
  const path = `/interface/wireguard/peers/${encodeURIComponent(id)}`;
  await rest(conf, "PATCH", path, { disabled: disabled ? "true" : "false" });
  if (!disabled && process.env.WG_ENABLE_FIX !== "0") {
    const orig = toBool(raw.responder);
    try {
      await rest(conf, "PATCH", path, { responder: orig ? "false" : "true" });
    } finally {
      await rest(conf, "PATCH", path, { responder: orig ? "true" : "false" });
    }
  }
  const after = await rest(conf, "GET", path);
  return shapePeer(after);
}

module.exports = {
  KEYS, routerConf, allRouters, missingRouterEnv, rest, listPeers, setDisabled,
  observeFingerprint, parseDuration, shapePeer,
};
