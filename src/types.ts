/**
 * Cloudflare Worker bindings & environment variables.
 *
 * Secrets (set via `wrangler secret put NAME`):
 *   ACCOUNTS              — JSON array of {name, cookie} objects (required)
 *   FEISHU_WEBHOOK_URL    — Feishu custom-bot incoming webhook URL
 *   FEISHU_WEBHOOK_SECRET — Feishu signing secret (optional)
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
 */
export interface Account {
  name: string;
  cookie: string;
  userId: string;
  userAgent?: string;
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
  /** Days until the current cookie expires (decoded from session payload). */
  cookieDaysLeft?: number;
  /** True if cookieDaysLeft <= COOKIE_WARN_DAYS — surface in notifications. */
  cookieExpiringSoon?: boolean;
  /** User-friendly description of post-check-in balance, e.g. "$25.00". */
  balance?: string;
  /** Reward delta from the sign-in API, if reported (e.g. "+$25"). */
  reward?: string;
}
