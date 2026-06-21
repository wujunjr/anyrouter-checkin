/**
 * Cloudflare Worker bindings & environment variables.
 *
 * Secrets (set via `wrangler secret put NAME`):
 *   ACCOUNTS              — JSON array of {name, cookie} objects (required)
 *   FEISHU_WEBHOOK_URL    — Feishu webhook URL. Three flavors are auto-
 *                           detected from the URL (see src/notify.ts):
 *                             • Custom Bot  — open.feishu.cn/open-apis/bot/v2/hook/<id>
 *                             • 飞书流程     — www.feishu.cn/flow/api/trigger-webhook/<id>
 *                             • 多维表格工作流 — <tenant>.feishu.cn/base/workflow/webhook/event/<id>
 *                           The 多维表格 flavor is the recommended replacement
 *                           for the deprecated 飞书机器人助手.
 *   FEISHU_WEBHOOK_SECRET — Feishu bot signing secret (optional; bot flavor only)
 *   MANUAL_TRIGGER_KEY    — random string required to hit /trigger
 *
 * Plain vars (in wrangler.toml [vars]):
 *   ANYROUTER_URL         — target site URL
 *   LOGGED_IN_MARKER      — primary substring that proves logged-in state
 *   LOGGED_IN_MARKER_ALT  — comma-separated fallback markers
 *
 * KV namespace (bound as CHECKIN_KV):
 *   Stores `success:<account>:<YYYY-MM-DD>` markers so retry crons skip
 *   accounts that already succeeded today.
 */
export interface Env {
  // secrets
  ACCOUNTS: string;
  FEISHU_WEBHOOK_URL?: string;
  FEISHU_WEBHOOK_SECRET?: string;
  MANUAL_TRIGGER_KEY?: string;

  // vars
  ANYROUTER_URL: string;
  LOGGED_IN_MARKER: string;
  LOGGED_IN_MARKER_ALT?: string;
  /** Optional override: full URL of the sign-in API. Defaults to /api/user/sign_in under ANYROUTER_URL. */
  SIGN_IN_API_URL?: string;
  /** Optional override: full URL of the user-info API. Defaults to /api/user/self under ANYROUTER_URL. */
  USER_SELF_API_URL?: string;
  /** Optional override for the Aliyun WAF unsbox table (40 comma-sep ints). */
  ACW_UNSBOX?: string;
  /** Optional override for the Aliyun WAF XOR key (40 hex chars). */
  ACW_XOR_HEX?: string;

  // KV
  CHECKIN_KV: KVNamespace;
}

/**
 * One account configuration. Stored inside ACCOUNTS as JSON.
 *
 *   name   — short label used in logs and notifications (e.g. "alice").
 *            Avoid PII — this string appears in Feishu messages.
 *   cookie — full Cookie header value, e.g. "session=abc; foo=bar".
 *            Copy from browser via `document.cookie` while logged in.
 *   userId — numeric user id (the value sent as the `new-api-user`
 *            request header). anyrouter requires this on every API call;
 *            without it the server returns "未登录" even with a valid
 *            cookie. Find it in DevTools → Network → any /api/* request
 *            → Request Headers → new-api-user.
 *   userAgent (optional) — override the default User-Agent if needed.
 *   username/password (optional) — if set, the Worker can log in again when
 *            the session/access token is no longer valid. This is the only
 *            way to recover automatically after the 30-day session expires.
 */
export interface Account {
  name: string;
  cookie: string;
  userId: string;
  userAgent?: string;
  /** Base URL of the New-API/One-API site, e.g. "https://muyuan.do/".
   *  Defaults to ANYROUTER_URL when omitted (back-compat for anyrouter accounts). */
  baseUrl?: string;
  /** Override the sign-in API path (default "/api/user/sign_in"). */
  signInPath?: string;
  /** Override the user-info API path (default "/api/user/self"). */
  selfPath?: string;
  /** HTTP method for the sign-in/check-in call (default "POST"). Some New-API
   *  sites expose check-in as a GET. */
  signInMethod?: "GET" | "POST";
  /** Optional New-API "system access token" (系统访问令牌). When set, every API
   *  call is sent with `Authorization: Bearer <token>` (alongside the existing
   *  `new-api-user` header), so authentication no longer depends on the
   *  short-lived web session cookie. Use this for sites whose session expires
   *  fast (e.g. 1-2 days). Generate it in the site's
   *  个人设置 → 安全设置 → 系统访问令牌. */
  accessToken?: string;
  /** Login username/email for automatic session recovery. */
  username?: string;
  /** Login password for automatic session recovery. Store only in ACCOUNTS secret. */
  password?: string;
  /** Override the login API path (default "/api/user/login"). */
  loginPath?: string;
  /** When credentials are present, generate/cache a system access token after login.
   *  Defaults to true. Set false if you do not want the Worker to rotate that token. */
  autoAccessToken?: boolean;
}

/**
 * Result of one check-in attempt for one account.
 */
export interface CheckinResult {
  account: string;
  ok: boolean;
  /** Short human-readable status (e.g. "Logged in", "Cookie expired"). */
  status: string;
  /** HTTP status code of the final response (0 if request failed). */
  httpStatus: number;
  /** Bytes received in the response body. */
  bodyBytes: number;
  /** Total time in ms across all attempts. */
  durationMs: number;
  /** How many attempts were made (1 = first try succeeded). */
  attempts: number;
  /** Truncated excerpt of body for debugging (only on failure). */
  excerpt?: string;
  /** Skipped because KV says account already succeeded today. */
  skipped?: boolean;
  /** True if the server sent a refreshed cookie which we saved to KV. */
  cookieRenewed?: boolean;
  /** True if the Worker generated/refreshed a cached system access token. */
  accessTokenRenewed?: boolean;
  /** Days until the current cookie expires (decoded from session payload). */
  cookieDaysLeft?: number;
  /** True if cookieDaysLeft <= COOKIE_WARN_DAYS — surface in notifications. */
  cookieExpiringSoon?: boolean;
  /** User-friendly description of post-check-in balance, e.g. "$25.00". */
  balance?: string;
  /** Reward delta from the sign-in API, if reported (e.g. "+$25"). */
  reward?: string;
  /** Beijing-time "HH:MM" at which this attempt ran (set when persisted to KV). */
  atLocal?: string;
  /** How many attempt-rounds this account has used today (1-based). Used to
   *  cap retries per day so we don't hammer the site on persistent failures. */
  roundsToday?: number;
}
