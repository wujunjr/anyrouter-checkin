#!/usr/bin/env node
/**
 * ⚠️ 已废弃（2026-12-14）——不要再用这个脚本。
 *
 * 站点在 2026-12-06 前后把认证整体换成了 Bearer 令牌：不再下发 `session` cookie，
 * `POST /api/user/sign_in` 已 404，签到改为 `POST /api/user/checkin`。
 * 下方「只认 session cookie、不认 accessToken」的前提**已经不成立**：
 * 现在反过来——系统访问令牌（accessToken）和密码登录都能直接签到。
 *
 * 换凭据的新做法：在 accounts.json 里给账号配 `accessToken`（系统访问令牌），
 * 或配 `username` / `password`（Worker 每次运行自动登录换新 JWT），
 * 然后 `cat accounts.json | npx wrangler secret put ACCOUNTS`。整个过程不需要浏览器。
 *
 * 文件保留只为留档：下面是旧 session 时代的实现。
 *
 * ---------------------------------------------------------------------------
 * refresh-session.mjs — 刷新 anyrouter 账号的 session cookie
 *
 * 为什么需要它：
 *   anyrouter.top 这个分叉的签到接口（POST /api/user/sign_in）**只认 session cookie，
 *   不认「系统访问令牌」(accessToken)**。session 是 gorilla securecookie：签发时间戳内嵌、
 *   签名覆盖，服务端按 30 天校验 —— 到期无法续期，只能重新登录拿一份新的。
 *   所以换 accessToken 解决不了这个 30 天周期。
 *
 * 它做什么：
 *   1. 通过 CDP 读本机浏览器里 anyrouter.top 的 session cookie（只读这个域）
 *   2. 校验它确实是**目标账号的登录态**（调 /api/user/self，比对返回的 id 与账号 userId）
 *   3. 通过后才写回 accounts.json（保留原有缩进）
 *   4. 打印下一条要执行的命令
 *
 * ⚠️ 两个已踩过的坑，别删这些校验：
 *   - 阿里云 ESA 的 WAF 挑战页是 **HTTP 200**，body 是 `<script>var arg1=...`。
 *     只判断 status===200 会得到**假阳性**。必须用 isChallenge() 识别并重解。
 *   - 访问 /api/oauth/state 会往 cookie jar 里塞一个**只有 oauth_state 的临时 session**，
 *     名字也叫 `session`，但它不是登录态（拿去调 API 一律 401）。
 *     所以必须比对 /api/user/self 返回的 data.id 是否等于目标账号的 userId。
 *
 * 用法：
 *   # 前提：先在本机浏览器登录 https://anyrouter.top/（Linux.do 或 GitHub SSO），
 *   #       且该浏览器以调试端口启动（msedge --remote-debugging-port=9222）
 *   node tools/refresh-session.mjs            # 默认刷新 linuxdo
 *   node tools/refresh-session.mjs wujunjr    # 指定账号名
 *   CDP_URL=http://127.0.0.1:9333 node tools/refresh-session.mjs
 */

import * as fs from "node:fs";
import * as path from "node:path";

const CDP_URL = process.env.CDP_URL || "http://127.0.0.1:9222";
const SITE = process.env.SITE || "https://anyrouter.top";
const SITE_HOST = new URL(SITE).host;
const ACCOUNT = process.argv[2] || "linuxdo";
const ACCOUNTS_PATH = path.resolve(process.cwd(), "accounts.json");
const SESSION_MAX_AGE_DAYS = 30;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// --- Aliyun acw_sc__v2 solver (keep in sync with src/waf.ts) ----------------
const UNSBOX = [
  15, 35, 29, 24, 33, 16, 1, 38, 10, 9, 19, 31, 40, 27, 22, 23, 25, 13, 6, 11,
  39, 18, 20, 8, 14, 21, 32, 26, 2, 30, 7, 4, 17, 5, 3, 28, 34, 37, 12, 36,
];
const XOR_HEX = "3000176000856006061501533003690027800375";

function solveAcwScV2(arg1) {
  const permuted = new Array(40).fill("0");
  for (let z = 0; z < 40; z++) permuted[z] = arg1[UNSBOX[z] - 1];
  const a2 = permuted.join("");
  let out = "";
  for (let i = 0; i < 40; i += 2) {
    const a = parseInt(a2.slice(i, i + 2), 16);
    const b = parseInt(XOR_HEX.slice(i, i + 2), 16);
    out += (a ^ b).toString(16).padStart(2, "0");
  }
  return out;
}

const arg1Of = (b) => {
  const m = b.match(/var\s+arg1\s*=\s*['"]([0-9A-Fa-f]{40})['"]/);
  return m ? m[1].toUpperCase() : null;
};
const isChallenge = (b) => /var\s+arg1\s*=\s*['"][0-9A-Fa-f]{40}['"]/.test(b);

function mergeSetCookie(current, setCookiesOrHeaders) {
  // 接受两种入参：Set-Cookie 字符串数组，或 fetch 返回的 Headers 对象。
  const list = Array.isArray(setCookiesOrHeaders)
    ? setCookiesOrHeaders
    : typeof setCookiesOrHeaders?.getSetCookie === "function"
      ? setCookiesOrHeaders.getSetCookie()
      : [];
  const map = {};
  for (const part of current.split(";")) {
    const t = part.trim();
    if (!t) continue;
    const i = t.indexOf("=");
    if (i > 0) map[t.slice(0, i)] = t.slice(i + 1);
  }
  for (const sc of list) {
    const i = sc.indexOf("=");
    if (i <= 0) continue;
    const name = sc.slice(0, i).trim();
    const rest = sc.slice(i + 1);
    const semi = rest.indexOf(";");
    map[name] = (semi < 0 ? rest : rest.slice(0, semi)).trim();
  }
  return Object.entries(map)
    .map(([k, v]) => k + "=" + v)
    .join("; ");
}

/** fetch + 自动解 acw_sc__v2 挑战（挑战页也是 HTTP 200，必须按 body 判断） */
async function fetchWithWaf(url, cookie, extra) {
  let c = cookie;
  for (let i = 0; i <= 5; i++) {
    const r = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json", ...extra, Cookie: c },
      redirect: "follow",
    });
    const body = await r.text();
    c = mergeSetCookie(c, r.headers);
    if (!isChallenge(body)) return { status: r.status, body, cookie: c };
    const a1 = arg1Of(body);
    if (!a1) return { status: r.status, body, cookie: c };
    c = mergeSetCookie(c, ["acw_sc__v2=" + solveAcwScV2(a1)]);
  }
  return { status: 0, body: "WAF 挑战连续 5 次未解开", cookie: c };
}

// --- CDP: read the browser cookie ------------------------------------------
function readCdpCookies() {
  return new Promise((resolve, reject) => {
    fetch(CDP_URL + "/json/version")
      .then((r) => r.json())
      .then((v) => {
        const ws = new WebSocket(v.webSocketDebuggerUrl);
        const pending = new Map();
        let seq = 0;
        const send = (method, params) =>
          new Promise((res, rej) => {
            const id = ++seq;
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        ws.addEventListener("message", (ev) => {
          const m = JSON.parse(ev.data);
          const p = pending.get(m.id);
          if (!p) return;
          pending.delete(m.id);
          m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
        });
        ws.addEventListener("open", async () => {
          try {
            const r = await send("Storage.getCookies", {});
            ws.close();
            resolve({ browser: v.Browser, cookies: r.cookies });
          } catch (e) {
            ws.close();
            reject(e);
          }
        });
        ws.addEventListener("error", () => reject(new Error("CDP websocket error")));
      })
      .catch(() =>
        reject(
          new Error(
            "连不上 " +
              CDP_URL +
              " —— 浏览器没开调试端口。\n" +
              "  先关掉该浏览器全部进程，再用非默认档案启动，例如：\n" +
              '  msedge.exe --user-data-dir="%LOCALAPPDATA%\\edge-automation\\User Data" --remote-debugging-port=9222',
          ),
        ),
      );
  });
}

function decodeSession(value) {
  try {
    const decoded = Buffer.from(value, "base64").toString("utf8");
    const ts = Number(decoded.split("|")[0]);
    return {
      decoded,
      issued:
        Number.isFinite(ts) && ts > 1_000_000_000 && ts < 10_000_000_000
          ? new Date(ts * 1000)
          : null,
    };
  } catch {
    return { decoded: "", issued: null };
  }
}

// --- main ------------------------------------------------------------------
const { browser, cookies } = await readCdpCookies();
console.log("CDP 浏览器: " + browser);

const hit = cookies.find(
  (c) =>
    c.name === "session" &&
    (c.domain === SITE_HOST || c.domain.endsWith("." + SITE_HOST)),
);

if (!hit) {
  console.error(
    "\n✗ 浏览器里没有 " + SITE_HOST + " 的 session cookie。\n" +
      "  先在这个浏览器里登录 " + SITE + "（Linux.do 或 GitHub SSO），再重跑本脚本。",
  );
  process.exit(1);
}

const { decoded, issued } = decodeSession(hit.value);
console.log("找到 session cookie: 长度 " + hit.value.length);
if (issued) {
  const expires = new Date(issued.getTime() + SESSION_MAX_AGE_DAYS * 86400000);
  console.log(
    "  签发 " + issued.toISOString().slice(0, 10) +
      "  → 到期 " + expires.toISOString().slice(0, 10) +
      "（剩 " + Math.round((expires - Date.now()) / 86400000) + " 天）",
  );
}
// gob 编码后关键词是 base64 形态，所以在解码结果里两种形态都查
const b64 = (s) => Buffer.from(s).toString("base64").replace(/=+$/, "");
const hasUsername = decoded.includes("username") || decoded.includes(b64("username"));
const hasOauthState = decoded.includes("oauth_state") || decoded.includes(b64("oauth_state"));
if (hasOauthState && !hasUsername) {
  console.error(
    "\n✗ 这个 session 只装了 oauth_state，是 OAuth 流程的**临时会话**，不是登录态。\n" +
      "  （访问 /api/oauth/state 会生成它，名字也叫 session，但拿去调 API 一律 401）\n" +
      "  → 在浏览器里真正登录一次 " + SITE + " 后再重跑。",
  );
  process.exit(1);
}

if (!fs.existsSync(ACCOUNTS_PATH)) {
  console.error("\n✗ 找不到 " + ACCOUNTS_PATH);
  process.exit(1);
}
const accounts = JSON.parse(fs.readFileSync(ACCOUNTS_PATH, "utf8"));
const target = accounts.find((a) => a.name === ACCOUNT);
if (!target) {
  console.error(
    "\n✗ accounts.json 里没有账号 " + ACCOUNT +
      "，现有: " + accounts.map((a) => a.name).join(", "),
  );
  process.exit(1);
}

const cookieHeader = "session=" + hit.value;

// 先验证再落盘：必须确认这份 session 属于目标账号
const wafWarm = await fetchWithWaf(SITE + "/", cookieHeader, {
  Accept: "text/html",
});
const self = await fetchWithWaf(
  SITE + "/api/user/self",
  wafWarm.cookie,
  { "new-api-user": String(target.userId) },
);

let data = null;
try {
  data = JSON.parse(self.body)?.data ?? null;
} catch {
  /* not json */
}

console.log("验证 GET /api/user/self → HTTP " + self.status);

if (!data || !data.id) {
  console.error(
    "  ✗ 没拿到用户数据，session 不可用。\n" +
      "    原始响应: " + self.body.slice(0, 200).replace(/\s+/g, " ") + "\n" +
      "    常见原因：这份 session 不是登录态（例如只是 OAuth 临时会话），或已过期。\n" +
      "    → 请在浏览器里真正登录一次 " + SITE + " 后重跑。",
  );
  process.exit(1);
}
if (String(data.id) !== String(target.userId)) {
  console.error(
    "  ✗ 身份不匹配！这份 session 属于 id=" + data.id + "（" + data.username +
      "），但账号 [" + ACCOUNT + "] 期望 id=" + target.userId + "。\n" +
      "    → 拒绝写入。请确认浏览器登录的是正确的账号。",
  );
  process.exit(1);
}
console.log(
  "  ✓ 身份匹配: id=" + data.id + " username=" + data.username +
    (data.quota !== undefined ? " quota=" + data.quota : ""),
);

const before = target.cookie;
const changed = before !== cookieHeader;
target.cookie = cookieHeader;
fs.writeFileSync(ACCOUNTS_PATH, JSON.stringify(accounts, null, 2) + "\n");
console.log(
  "\n✓ accounts.json 已更新 [" + ACCOUNT + "] " +
    (changed ? "（已替换为新 session）" : "（与原有值逐字节相同）") +
    (issued ? "  新 session 签发 " + issued.toISOString().slice(0, 10) : ""),
);

console.log(
  "\n下一步（本机执行，把新配置推到 Cloudflare）：\n" +
    "  Get-Content accounts.json -Raw | npx wrangler secret put ACCOUNTS\n" +
    "然后触发一次验证：\n" +
    '  curl "https://anyrouter-checkin.wujunjr.workers.dev/trigger?key=<MANUAL_TRIGGER_KEY>"',
);
