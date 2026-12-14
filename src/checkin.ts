import type { Account, CheckinResult, Env } from "./types";
import { extractArg1, isWafChallenge, solveAcwScV2 } from "./waf";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** Matches the Chrome UA above; WAFs flag requests whose client hints are
 *  missing or inconsistent with the UA. */
const DEFAULT_SEC_CH_UA = '"Chromium";v="124", "Google Chrome";v="124", "Not-A/Brand";v="99"';

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 5;
const RETRY_BACKOFF_MS = [1_000, 2_500, 5_000, 8_000]; // delays before attempts 2..5
const MAX_EXCERPT_LEN = 400;
/** How many times one API/page call may re-solve a fresh WAF challenge and
 *  retry before giving up. The WAF re-challenges intermittently even with a
 *  valid cookie, and every challenge carries a new arg1. */
const MAX_WAF_RESOLVES = 3;

export const COOKIE_LIFETIME_DAYS = 30;
export const COOKIE_WARN_DAYS = 3;

/** anyrouter's token-auth check-in route. Also the marker that separates token
 *  mode from the legacy `/api/user/sign_in` cookie flow. */
const DEFAULT_CHECKIN_PATH = "/api/user/checkin";

function renewedCookieKey(name: string): string {
  return `cookie:${name}`;
}

function renewedAccessTokenKey(name: string): string {
  return `access-token:${name}`;
}

// ---------------------------------------------------------------------------
// Public entry — one account, with retry.
// ---------------------------------------------------------------------------

/**
 * Full check-in flow for one account — two modes.
 *
 * TOKEN MODE (anyrouter.top since 2026-12-06, where the site replaced its
 * session-cookie auth with Bearer tokens):
 *   1. Warm the WAF (GET the page, solve acw_sc__v2 if challenged).
 *   2. Acquire an access token: system `accessToken`, else log in with
 *      username/password, else exchange a refresh-token cookie for a JWT.
 *   3. POST /api/user/checkin with `Authorization: Bearer <token>`.
 *   4. GET /api/user/self for the balance + identity check.
 *
 * LEGACY COOKIE MODE (older New-API deployments, and only for accounts that
 * pin `signInPath` to something other than /api/user/checkin):
 *   1. Load any KV-renewed cookie (rolling expiry), falling back to the
 *      bootstrap cookie from ACCOUNTS.
 *   2. Warm up the WAF as above.
 *   3. POST /api/user/sign_in with the `new-api-user` header — the check-in.
 *   4. GET /api/user/self to verify success and extract the balance.
 *
 * Retries on network errors, 5xx, 429. On 401/403 we stop: unless the
 * credentials themselves change, another attempt cannot succeed.
 */
export async function checkinOne(account: Account, env: Env): Promise<CheckinResult> {
  // --- mode dispatch -------------------------------------------------------
  // An account opts OUT of token mode only by pinning signInPath to a
  // non-anyrouter route. Everything else (i.e. every anyrouter account) uses
  // whatever credential it has: accessToken, username/password, refreshToken.
  const pinnedLegacy =
    account.signInPath !== undefined && account.signInPath !== DEFAULT_CHECKIN_PATH;
  const hasTokenCredentials = !!(account.accessToken || account.refreshToken ||
    (account.username && account.password));
  if (!pinnedLegacy && hasTokenCredentials) {
    return checkinOneToken(account, env);
  }

  const startedAt = Date.now();

  const renewed = await env.CHECKIN_KV.get(renewedCookieKey(account.name));
  const renewedAccessToken = await env.CHECKIN_KV.get(renewedAccessTokenKey(account.name));

  // For accounts with username/password the Worker can auto-recover, prefer a
  // refreshed KV cookie (falling back to the bootstrap cookie from ACCOUNTS).
  // For SSO-only accounts (e.g. Linux.do OAuth, no username/password) the
  // Worker CANNOT auto-refresh credentials, so the bootstrap cookie in ACCOUNTS
  // is the single source of truth — never use a possibly-stale KV copy. If the
  // KV cookie is expired we also discard it so a freshly uploaded one takes
  // effect on the next deploy.
  const canAutoRecover = !!(account.username && account.password);

  let cookieHeader: string;
  if (canAutoRecover) {
    cookieHeader = renewed ?? account.cookie;
    if (renewed) {
      const age = analyzeCookieAge(renewed);
      if (age.daysLeft !== undefined && age.daysLeft <= 0) {
        console.log(
          `[${account.name}] KV-cached cookie expired (daysLeft=${age.daysLeft}); using bootstrap cookie from ACCOUNTS`,
        );
        cookieHeader = account.cookie;
        await env.CHECKIN_KV.delete(renewedCookieKey(account.name));
      }
    }
  } else {
    cookieHeader = account.cookie;
  }

  // For SSO-only accounts prefer the accessToken from ACCOUNTS over any stale
  // KV cache (the Worker cannot refresh it). For recoverable accounts the
  // refreshed KV token wins.
  const effectiveAccessToken = canAutoRecover
    ? renewedAccessToken ?? account.accessToken
    : account.accessToken ?? renewedAccessToken ?? undefined;

  let cookieRenewed = false;
  let accessTokenRenewed = false;
  let activeAccount: Account = {
    ...account,
    accessToken: effectiveAccessToken,
  };
  let authRecoveryAttempted = false;
  let tokenlessTried = false;

  // Per-account site. Accounts without baseUrl fall back to ANYROUTER_URL, so
  // existing anyrouter accounts behave exactly as before.
  const base = account.baseUrl ?? env.ANYROUTER_URL;
  const signInUrl = resolveApiUrl(
    base,
    account.signInPath,
    !!account.baseUrl,
    env.SIGN_IN_API_URL,
    "/api/user/sign_in",
  );
  const selfUrl = resolveApiUrl(
    base,
    account.selfPath,
    !!account.baseUrl,
    env.USER_SELF_API_URL,
    "/api/user/self",
  );
  const loginUrl = new URL(account.loginPath ?? "/api/user/login", base).toString();
  const tokenUrl = new URL("/api/user/token", base).toString();

  let lastErr = "";
  let lastHttpStatus = 0;
  let lastBodyBytes = 0;
  let lastExcerpt: string | undefined;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      const delay = RETRY_BACKOFF_MS[attempt - 2] ?? 5_000;
      await sleep(delay);
    }

    try {
      // -- Step 1: WAF warm-up --
      const warm = await wafWarmup(activeAccount, cookieHeader, env, base);
      cookieHeader = warm.cookieHeader;
      if (warm.fatal) {
        lastErr = warm.fatal;
        lastHttpStatus = warm.httpStatus;
        lastBodyBytes = warm.bodyBytes;
        lastExcerpt = warm.excerpt;
        continue;
      }

      // -- Step 2: sign-in / check-in. POST by default; native New-API
      //    check-in routes (e.g. /api/user/checkin on some sites) may instead be
      //    GET. Try the configured/default verb; if the route rejects it
      //    (404/405) transparently retry with the other verb, so we don't need
      //    to know up-front which one the site expects. Pin it via signInMethod
      //    once known to skip the extra request. --
      const primaryMethod: "GET" | "POST" = account.signInMethod ?? "POST";
      const signOut = await apiCallWithWaf(
        signInUrl,
        primaryMethod,
        activeAccount,
        cookieHeader,
        env,
        base,
      );
      cookieHeader = signOut.cookieHeader;
      if (signOut.cookieRenewed) cookieRenewed = true;
      let signRes = signOut.response;

      if (signRes.status === 404 || signRes.status === 405) {
        const altMethod: "GET" | "POST" = primaryMethod === "POST" ? "GET" : "POST";
        console.log(
          `[${account.name}] sign-in ${primaryMethod} → HTTP ${signRes.status}; retrying as ${altMethod}`,
        );
        const altOut = await apiCallWithWaf(
          signInUrl,
          altMethod,
          activeAccount,
          cookieHeader,
          env,
          base,
        );
        cookieHeader = altOut.cookieHeader;
        if (altOut.cookieRenewed) cookieRenewed = true;
        // Only adopt the alt result if it cleared the method/route rejection.
        if (altOut.response.status !== 404 && altOut.response.status !== 405) {
          signRes = altOut.response;
        }
      }
      console.log(
        `[${account.name}] sign_in HTTP ${signRes.status} body=${truncate(signRes.body, 300)}`,
      );

      // If the sign-in endpoint returns an HTML page instead of JSON, the
      // target site is almost certainly dead/expired/parked (or has moved).
      // Report this clearly instead of mis-parsing it as a normal failure.
      if (isHtmlResponse(signRes.body) && signRes.status !== 200) {
        return finalize(
          {
            account: account.name,
            ok: false,
            status: `目标站点 ${base} 返回网页（HTTP ${signRes.status}，疑似域名失效/停放页），无法签到 — 请更新站点地址`,
            httpStatus: signRes.status,
            bodyBytes: signRes.bodyBytes,
            durationMs: Date.now() - startedAt,
            attempts: attempt,
            excerpt: truncate(signRes.body, MAX_EXCERPT_LEN),
            cookieRenewed,
            accessTokenRenewed,
          },
          cookieHeader,
          env,
          activeAccount,
        );
      }

      lastHttpStatus = signRes.status;
      lastBodyBytes = signRes.bodyBytes;

      if (signRes.status >= 500 || signRes.status === 429) {
        lastErr = `sign_in HTTP ${signRes.status}`;
        lastExcerpt = truncate(signRes.body, MAX_EXCERPT_LEN);
        continue; // retryable
      }
      const signParsed = safeJson(signRes.body);
      const signMessage = pickString(signParsed, ["message", "msg", "data"]) ?? "";
      const signSuccess = pickBool(signParsed, ["success"]) ?? null;
      const alreadyToday =
        containsAny(signMessage, ["\u5df2\u7b7e\u5230", "\u5df2\u7ecf\u7b7e\u5230", "\u4eca\u65e5\u5df2\u7b7e\u5230"]) ||
        /already.+sign|already.+check/i.test(signMessage) ||
        (signSuccess === false && signMessage.includes("\u5df2"));
      const signAcceptedByBody =
        signSuccess === true ||
        alreadyToday ||
        containsAny(signMessage, ["\u7b7e\u5230\u6210\u529f", "\u7b7e\u5230\u5df2\u5b8c\u6210"]) ||
        /check.?in.+success|signed.+in/i.test(signMessage);

      // Some New-API deployments disable the daily check-in feature server-side.
      // Hitting /api/user/checkin then returns HTTP 200 with
      // {"message":"签到功能未启用","success":false}. This is a site config, not a
      // credential/code failure — treat it as a benign skip so the daily report
      // doesn't cry wolf every morning. Auth (cookie + access token) is fine.
      const featureDisabled =
        /签到功能未启用|签到.{0,4}未开启|签到.{0,4}未启用|check.?in.{0,12}(not\s*enabled|disabled)/i.test(
          signMessage,
        );
      if (featureDisabled) {
        return finalize(
          {
            account: account.name,
            ok: true,
            status: `签到功能未启用（站点关闭了签到，无需也无法签到）— ${signMessage}`,
            httpStatus: signRes.status,
            bodyBytes: signRes.bodyBytes,
            durationMs: Date.now() - startedAt,
            attempts: attempt,
            cookieRenewed,
            accessTokenRenewed,
          },
          cookieHeader,
          env,
          activeAccount,
        );
      }

      if (!signAcceptedByBody && isAuthFailure(signRes.status, signParsed, signMessage)) {
        // If we authenticated with a Bearer token and it failed, the token may
        // be invalid/expired. Retry this attempt's flow with the token stripped,
        // relying on the session cookie alone — a rotted "系统访问令牌" can 401 an
        // otherwise-valid cookie (esp. for Native New-API SSO-only accounts that
        // have no username/password to fall back on). This is safe: it only
        // triggers on an auth failure and runs at most once per attempt.
        if (activeAccount.accessToken && !tokenlessTried) {
          tokenlessTried = true;
          console.log(
            `[${account.name}] sign_in auth failed WITH Bearer token (HTTP ${signRes.status}); ` +
              `retrying without it (cookie-only)`,
          );
          activeAccount = { ...activeAccount, accessToken: undefined };
          if (attempt >= MAX_ATTEMPTS) attempt = MAX_ATTEMPTS - 1;
          continue;
        }
        if (!authRecoveryAttempted) {
          authRecoveryAttempted = true;
          const recovered = await recoverAuthentication(
            activeAccount,
            cookieHeader,
            env,
            base,
            loginUrl,
            tokenUrl,
          );
          cookieHeader = recovered.cookieHeader;
          if (recovered.cookieRenewed) cookieRenewed = true;
          if (recovered.accessToken) {
            activeAccount = { ...activeAccount, accessToken: recovered.accessToken };
            accessTokenRenewed = true;
          }
          if (recovered.ok) {
            console.log(`[${account.name}] authentication recovered; retrying check-in`);
            if (attempt >= MAX_ATTEMPTS) attempt = MAX_ATTEMPTS - 1;
            continue;
          }
          return finalize(
            {
              account: account.name,
              ok: false,
              status: `${signRes.status ? `sign_in HTTP ${signRes.status}; ` : ""}${recovered.status}`,
              httpStatus: signRes.status,
              bodyBytes: signRes.bodyBytes,
              durationMs: Date.now() - startedAt,
              attempts: attempt,
              excerpt: truncate(signRes.body, MAX_EXCERPT_LEN),
              cookieRenewed,
              accessTokenRenewed,
            },
            cookieHeader,
            env,
            activeAccount,
          );
        }
      }

      if (signSuccess === false && !signAcceptedByBody) {
        return finalize(
          {
            account: account.name,
            ok: false,
            status: `sign_in rejected${signMessage ? `: ${signMessage}` : ""}`,
            httpStatus: signRes.status,
            bodyBytes: signRes.bodyBytes,
            durationMs: Date.now() - startedAt,
            attempts: attempt,
            excerpt: truncate(signRes.body, MAX_EXCERPT_LEN),
            cookieRenewed,
            accessTokenRenewed,
          },
          cookieHeader,
          env,
          activeAccount,
        );
      }

      if (signRes.status >= 400) {
        if (signAcceptedByBody) {
          console.log(
            `[${account.name}] sign-in HTTP ${signRes.status} accepted by body message: ${signMessage}`,
          );
        } else {
        // 401 / 403 / 404 — almost certainly cookie expired or new-api-user wrong
        return finalize(
          {
            account: account.name,
            ok: false,
            status: `sign_in HTTP ${signRes.status}${signMessage ? `: ${signMessage}` : ""}`,
            httpStatus: signRes.status,
            bodyBytes: signRes.bodyBytes,
            durationMs: Date.now() - startedAt,
            attempts: attempt,
            excerpt: truncate(signRes.body, MAX_EXCERPT_LEN),
            cookieRenewed,
            accessTokenRenewed,
          },
          cookieHeader,
          env,
          activeAccount,
        );
        }
      }
      // If the body is STILL a WAF challenge despite our retries inside
      // apiCallWithWaf, treat the outer attempt as failed and retry.
      if (isWafChallenge(signRes.body)) {
        lastErr = "sign_in returned WAF challenge after solving";
        lastExcerpt = truncate(signRes.body, MAX_EXCERPT_LEN);
        continue; // retryable at outer loop
      }

      // -- Step 3: parse sign-in response --
      // anyrouter returns JSON like {"success": true, "message": "..."} or
      // {"success": false, "message": "今日已签到"}. Both are non-error from
      // our perspective: success=true means we just got the +$25, success=false
      // with "already signed in" means it was already done today.

      // -- Step 4: GET /api/user/self --
      const selfOut = await apiCallWithWaf(selfUrl, "GET", activeAccount, cookieHeader, env, base);
      cookieHeader = selfOut.cookieHeader;
      if (selfOut.cookieRenewed) cookieRenewed = true;
      const selfRes = selfOut.response;
      console.log(
        `[${account.name}] user/self HTTP ${selfRes.status} body=${truncate(selfRes.body, 500)}`,
      );
      // cookie merge already handled inside apiCallWithWaf

      lastHttpStatus = selfRes.status;
      lastBodyBytes = selfRes.bodyBytes;

      if (selfRes.status >= 500 || selfRes.status === 429) {
        lastErr = `user/self HTTP ${selfRes.status}`;
        lastExcerpt = truncate(selfRes.body, MAX_EXCERPT_LEN);
        continue; // retryable
      }
      if (isWafChallenge(selfRes.body)) {
        // sign_in already succeeded above (POST returned non-WAF 200). The
        // user/self call is purely for reading the post-checkin balance.
        // If WAF is being flaky on this read-only endpoint after both the
        // outer warmup and the inner apiCallWithWaf retry, the sign-in
        // itself is still valid — we just can't display the balance.
        //
        // Treat this as success-with-missing-balance instead of marking the
        // entire attempt as failed (which historically caused false ❌        // notifications even though the +$25 had already been credited).
        console.log(
          `[${account.name}] user/self WAF-blocked but sign_in succeeded; ` +
            `reporting ok with no balance`,
        );
        const statusMsg = alreadyToday
          ? `Already signed in today — ${signMessage || "OK"} (balance unreadable: WAF)`
          : signSuccess === true
            ? `Signed in successfully — ${signMessage || "OK"} (balance unreadable: WAF)`
            : signMessage
              ? `Signed in (server message: ${signMessage}) (balance unreadable: WAF)`
              : "Signed in (balance unreadable: WAF)";
        const tokenRefresh = await maybeGenerateAccessToken(
          activeAccount,
          cookieHeader,
          env,
          base,
          tokenUrl,
        );
        cookieHeader = tokenRefresh.cookieHeader;
        if (tokenRefresh.cookieRenewed) cookieRenewed = true;
        if (tokenRefresh.accessToken) {
          activeAccount = { ...activeAccount, accessToken: tokenRefresh.accessToken };
          accessTokenRenewed = true;
        }
        return finalize(
          {
            account: account.name,
            ok: true,
            status: statusMsg,
            httpStatus: signRes.status,
            bodyBytes: signRes.bodyBytes + selfRes.bodyBytes,
            durationMs: Date.now() - startedAt,
            attempts: attempt,
            cookieRenewed,
            accessTokenRenewed,
            balance: undefined,
            reward: alreadyToday ? undefined : signMessage || undefined,
          },
          cookieHeader,
          env,
          activeAccount,
        );
      }
      if (selfRes.status >= 400) {
        return finalize(
          {
            account: account.name,
            ok: false,
            status: `user/self HTTP ${selfRes.status} — cookie or new-api-user likely invalid`,
            httpStatus: selfRes.status,
            bodyBytes: selfRes.bodyBytes,
            durationMs: Date.now() - startedAt,
            attempts: attempt,
            excerpt: truncate(selfRes.body, MAX_EXCERPT_LEN),
            cookieRenewed,
            accessTokenRenewed,
          },
          cookieHeader,
          env,
          activeAccount,
        );
      }

      const selfParsed = safeJson(selfRes.body);
      const selfData = (selfParsed as { data?: unknown } | undefined)?.data ?? selfParsed;
      const quota = pickNumber(selfData as Record<string, unknown> | undefined, [
        "quota",
        "balance",
        "remain_quota",
      ]);
      const balance = quota !== undefined ? formatQuota(quota) : undefined;

      // Success — sign-in API responded 200, /api/user/self responded 200.
      const statusMsg = alreadyToday
        ? `Already signed in today — ${signMessage || "OK"}`
        : signSuccess === true
          ? `Signed in successfully — ${signMessage || "OK"}`
          : signMessage
            ? `Signed in (server message: ${signMessage})`
            : "Signed in";

      const tokenRefresh = await maybeGenerateAccessToken(
        activeAccount,
        cookieHeader,
        env,
        base,
        tokenUrl,
      );
      cookieHeader = tokenRefresh.cookieHeader;
      if (tokenRefresh.cookieRenewed) cookieRenewed = true;
      if (tokenRefresh.accessToken) {
        activeAccount = { ...activeAccount, accessToken: tokenRefresh.accessToken };
        accessTokenRenewed = true;
      }

      return finalize(
        {
          account: account.name,
          ok: true,
          status: statusMsg,
          httpStatus: signRes.status,
          bodyBytes: signRes.bodyBytes + selfRes.bodyBytes,
          durationMs: Date.now() - startedAt,
          attempts: attempt,
          cookieRenewed,
          accessTokenRenewed,
          balance,
          reward: alreadyToday ? undefined : signMessage || undefined,
        },
        cookieHeader,
        env,
        activeAccount,
      );
    } catch (err) {
      lastErr = describeFetchError(err, base);
    }
  }

  return finalize(
    {
      account: account.name,
      ok: false,
      status: lastErr || "Unknown failure",
      httpStatus: lastHttpStatus,
      bodyBytes: lastBodyBytes,
      durationMs: Date.now() - startedAt,
      attempts: MAX_ATTEMPTS,
      excerpt: lastExcerpt,
      cookieRenewed,
      accessTokenRenewed,
    },
    cookieHeader,
    env,
    activeAccount,
  );
}

// ---------------------------------------------------------------------------
// JWT-auth check-in (anyrouter >= v1.0.0-rc.52, ~2026-12)
//
// Flow (all verified against the live site via CDP on 2026-12-06):
//   1. POST /api/user/auth/refresh with `Cookie: new_api_refresh=<token>`
//      -> { data: { access_token: "<JWT>", access_expires_at } }
//      The JWT is short-lived (~15 min) but the refresh token lasts ~30 days.
//   2. POST /api/user/checkin with `Authorization: Bearer <JWT>`
//      -> the actual check-in (replaces the removed /api/user/sign_in).
//   3. GET  /api/user/self   with the same Bearer JWT -> balance / identity.
//
// WAF challenges (acw_sc__v2) still apply to the first request; we reuse the
// same solver via apiCallWithWaf, but hand it a manual cookie header containing
// only new_api_refresh (the site no longer has a `session` cookie).
// ---------------------------------------------------------------------------
/**
 * Token-auth flow (anyrouter since ~2026-12-06).
 *
 * The site dropped the old session-cookie check-in: `POST /api/user/sign_in`
 * now 404s, `/api/user/checkin` is the check-in route, and every API wants
 * `Authorization: Bearer <token>`. Credentials are acquired in this order:
 *
 *   1. `accessToken` — the account's long-lived system token, used as-is.
 *      Cheapest and needs no round-trip (linuxdo).
 *   2. `username` + `password` — log in on every run to mint a fresh JWT.
 *      Self-renewing, so it never expires between runs (wujunjr).
 *   3. `refreshToken` — exchange the `new_api_refresh` cookie for a JWT.
 *      Kept as a fallback, but these tokens die as soon as anyone logs in
 *      again (the server rotates the session and clears the old cookie),
 *      so they are no longer a primary credential.
 */
async function checkinOneToken(account: Account, env: Env): Promise<CheckinResult> {
  const startedAt = Date.now();
  const base = account.baseUrl ?? env.ANYROUTER_URL;
  const refreshPath = "/api/user/auth/refresh";
  const loginPath = account.loginPath ?? "/api/user/login";
  const checkinPath = account.signInPath ?? DEFAULT_CHECKIN_PATH;
  const selfPath = account.selfPath ?? "/api/user/self";
  const refreshUrl = new URL(refreshPath, base).toString();
  const loginUrl = new URL(loginPath, base).toString();
  const checkinUrl = new URL(checkinPath, base).toString();
  const selfUrl = new URL(selfPath, base).toString();

  // WAF cookies come from KV (they only save a challenge round-trip). Session
  // credentials are deliberately per-run: a `new_api_refresh` minted by a login
  // is bound to that session and is cleared by the server at the next login, so
  // persisting it only creates stale state.
  const cachedCookie = await env.CHECKIN_KV.get(renewedCookieKey(account.name));
  let cookieHeader = cachedCookie ?? "";
  if (account.refreshToken) {
    cookieHeader = mergeCookie(cookieHeader, "new_api_refresh", account.refreshToken);
  }

  let jwt = "";
  let credSource = "";
  let authBytes = 0;
  let attempts = 0;
  let lastErr = "";
  let lastStatus = 0;
  let lastBytes = 0;
  let lastExcerpt: string | undefined;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(RETRY_BACKOFF_MS[attempt - 2] ?? 5_000);
    attempts = attempt;
    try {
      // -- Step 1: warm the WAF (GET page, solve acw_sc__v2 if challenged) --
      const warm = await wafWarmup(account, cookieHeader, env, base);
      cookieHeader = warm.cookieHeader;
      if (warm.fatal) {
        lastErr = warm.fatal;
        lastStatus = warm.httpStatus;
        lastBytes = warm.bodyBytes;
        lastExcerpt = warm.excerpt;
        continue;
      }

      // -- Step 2: acquire an access token (order documented above) --
      jwt = "";
      credSource = "";
      authBytes = 0;

      // 2a. Long-lived system access token — no extra round-trip.
      if (account.accessToken) {
        jwt = account.accessToken;
        credSource = "systemToken";
      }

      // 2b. Password login mints a fresh JWT on every run, so nothing expires
      //     between runs and no manual rotation is ever needed.
      if (!jwt && account.username && account.password) {
        const loginOut = await apiCallWithWaf(
          loginUrl,
          "POST",
          account,
          cookieHeader,
          env,
          base,
          { body: JSON.stringify({ username: account.username, password: account.password }) },
        );
        cookieHeader = loginOut.cookieHeader;
        const loginRes = loginOut.response;
        authBytes = loginRes.bodyBytes;
        if (loginRes.status >= 500 || loginRes.status === 429) {
          lastStatus = loginRes.status;
          lastBytes = loginRes.bodyBytes;
          lastErr = `login HTTP ${loginRes.status}`;
          lastExcerpt = truncate(loginRes.body, MAX_EXCERPT_LEN);
          continue;
        }
        const loginParsed = safeJson(loginRes.body);
        const mintedLogin =
          pickString(loginParsed, ["access_token"]) ??
          (pickNestedString(loginParsed, ["data", "access_token"]) ?? "");
        if (loginRes.status !== 200 || !mintedLogin) {
          lastStatus = loginRes.status;
          lastBytes = loginRes.bodyBytes;
          if (isWafChallenge(loginRes.body)) {
            lastErr = `login 遇到 WAF 挑战页（非登录态问题，解算未收敛）`;
            lastExcerpt = truncate(loginRes.body, MAX_EXCERPT_LEN);
            continue;
          }
          const msg =
            pickString(loginParsed, ["message", "msg"]) ?? `login HTTP ${loginRes.status}`;
          lastErr = `密码登录失败: ${msg}`;
          lastExcerpt = truncate(loginRes.body, MAX_EXCERPT_LEN);
          // 401/403 = wrong credentials / blocked account; retrying cannot help.
          if (loginRes.status === 401 || loginRes.status === 403) break;
          continue;
        }
        jwt = mintedLogin;
        credSource = "passwordLogin";
      }

      // 2c. Last resort: exchange a refresh-token cookie for a JWT.
      if (!jwt && account.refreshToken) {
        const refreshed = await apiCallWithWaf(
          refreshUrl,
          "POST",
          account,
          cookieHeader,
          env,
          base,
        );
        cookieHeader = refreshed.cookieHeader;
        const refreshRes = refreshed.response;
        authBytes = refreshRes.bodyBytes;
        if (refreshRes.status >= 500 || refreshRes.status === 429) {
          lastStatus = refreshRes.status;
          lastBytes = refreshRes.bodyBytes;
          lastErr = `auth/refresh HTTP ${refreshRes.status}`;
          lastExcerpt = truncate(refreshRes.body, MAX_EXCERPT_LEN);
          continue;
        }
        const refreshParsed = safeJson(refreshRes.body);
        const minted =
          pickString(refreshParsed, ["access_token"]) ??
          (pickNestedString(refreshParsed, ["data", "access_token"]) ?? "");
        if (refreshRes.status !== 200 || !minted) {
          lastStatus = refreshRes.status;
          lastBytes = refreshRes.bodyBytes;
          // A WAF challenge page can arrive with HTTP 200. Don't misreport it as
          // a dead refresh token — say so explicitly (the outer retry loop keeps
          // re-solving, and this message also tells the user what actually happened).
          if (isWafChallenge(refreshRes.body)) {
            lastErr = `auth/refresh 遇到 WAF 挑战页（非登录态问题，解算未收敛）`;
            lastExcerpt = truncate(refreshRes.body, MAX_EXCERPT_LEN);
            continue;
          }
          const msg =
            pickString(refreshParsed, ["message", "msg"]) ??
            `auth/refresh HTTP ${refreshRes.status}`;
          lastErr = `Refresh token 失效或鉴权失败: ${msg}`;
          lastExcerpt = truncate(refreshRes.body, MAX_EXCERPT_LEN);
          // 401/403 = refresh token dead -> no point retrying with the same value.
          if (refreshRes.status === 401 || refreshRes.status === 403) break;
          continue;
        }
        jwt = minted;
        credSource = "refreshToken";
      }

      if (!jwt) {
        lastErr =
          "没有可用凭据：请为账号配置 accessToken（系统访问令牌）或 username/password";
        break;
      }

      // -- Step 3: POST /api/user/checkin with Bearer JWT --
      const bearerAccount: Account = { ...account, accessToken: jwt };
      const checkOut = await apiCallWithWaf(
        checkinUrl,
        "POST",
        bearerAccount,
        cookieHeader,
        env,
        base,
      );
      cookieHeader = checkOut.cookieHeader;
      const checkRes = checkOut.response;
      const checkParsed = safeJson(checkRes.body);
      const checkMsg = pickString(checkParsed, ["message", "msg"]) ?? "";
      const alreadyToday =
        containsAny(checkMsg, ["今日已签到", "已签到", "重复签到", "already", "already signed"]) ||
        /\balready\b/i.test(checkMsg);

      if (checkRes.status >= 500 || checkRes.status === 429) {
        lastStatus = checkRes.status;
        lastBytes = checkRes.bodyBytes;
        lastErr = `checkin HTTP ${checkRes.status}`;
        lastExcerpt = truncate(checkRes.body, MAX_EXCERPT_LEN);
        continue;
      }
      if (checkRes.status !== 200 && !alreadyToday) {
        lastStatus = checkRes.status;
        lastBytes = checkRes.bodyBytes;
        lastErr = `checkin HTTP ${checkRes.status}: ${checkMsg || "unknown"}`;
        lastExcerpt = truncate(checkRes.body, MAX_EXCERPT_LEN);
        if (checkRes.status === 401 || checkRes.status === 403) break;
        continue;
      }

      // -- Step 4: GET /api/user/self for balance + identity check --
      const selfOut = await apiCallWithWaf(
        selfUrl,
        "GET",
        bearerAccount,
        cookieHeader,
        env,
        base,
      );
      cookieHeader = selfOut.cookieHeader;
      const selfRes = selfOut.response;
      const selfParsed = safeJson(selfRes.body);
      const selfData = (selfParsed as { data?: Record<string, unknown> })?.data;
      const selfId = selfData?.id;
      const quota = pickNumber(selfData, ["quota"]);
      const balance = quota !== undefined ? formatQuota(quota) : undefined;

      // Persist any refreshed WAF cookies for reuse (session cookie no longer
      // exists, but acw_* help avoid repeated challenges).
      if (cookieHeader !== (cachedCookie ?? "")) {
        await env.CHECKIN_KV.put(renewedCookieKey(account.name), cookieHeader, {
          expirationTtl: 60 * 60 * 24 * 60,
        });
      }

      const statusMsg = alreadyToday
        ? `Already checked in today — ${checkMsg || "OK"} (cred: ${credSource})`
        : `Checked in successfully — ${checkMsg || "OK"} (cred: ${credSource})`;

      return {
        account: account.name,
        ok: true,
        status: statusMsg,
        httpStatus: checkRes.status,
        bodyBytes: checkRes.bodyBytes + selfRes.bodyBytes + authBytes,
        durationMs: Date.now() - startedAt,
        attempts: attempt,
        balance,
        reward: alreadyToday ? undefined : checkMsg || undefined,
        // Identity mismatch is worth surfacing even on success (wrong account).
        excerpt:
          selfId !== undefined && String(selfId) !== String(account.userId)
            ? `WARN: self id=${selfId} != configured userId=${account.userId}`
            : undefined,
      };
    } catch (err) {
      lastErr = describeFetchError(err, base);
    }
  }

  return {
    account: account.name,
    ok: false,
    status: lastErr || "Unknown failure (token mode)",
    httpStatus: lastStatus,
    bodyBytes: lastBytes,
    durationMs: Date.now() - startedAt,
    attempts,
    excerpt: lastExcerpt,
  };
}

/**
 * Apply common post-processing: persist refreshed cookie to KV, attach
 * cookie-age fields.
 */
async function finalize(
  result: CheckinResult,
  finalCookie: string,
  env: Env,
  account: Account,
): Promise<CheckinResult> {
  if (result.cookieRenewed) {
    await env.CHECKIN_KV.put(renewedCookieKey(account.name), finalCookie, {
      // We only save the long-lived cookies — but we send `finalCookie` as-is
      // since downstream code merges the WAF cookies on every run anyway.
      // KV TTL is generous (60 days) to outlast the 30-day session.
      expirationTtl: 60 * 60 * 24 * 60,
    });
  }
  const { daysLeft, expiringSoon } = analyzeCookieAge(finalCookie);
  result.cookieDaysLeft = daysLeft;
  // A session-cookie expiry is self-healing ONLY when the Worker can log in
  // again with username/password. A long-lived system access token does NOT
  // help here: on this fork POST /api/user/sign_in authenticates by session
  // cookie only (presenting just a Bearer token gets 401 {}). So an SSO-only
  // account that happens to carry a token would never get the advance warning
  // and would just go dark on day 31. Suppress the warning only for accounts
  // that can actually auto-recover.
  const canAutoRecover = !!(account.username && account.password);
  result.cookieExpiringSoon = canAutoRecover ? false : expiringSoon;
  return result;
}

// ---------------------------------------------------------------------------
// Authentication recovery.
// ---------------------------------------------------------------------------

interface AuthRecoveryOutcome {
  ok: boolean;
  status: string;
  cookieHeader: string;
  cookieRenewed: boolean;
  accessToken?: string;
}

async function recoverAuthentication(
  account: Account,
  cookieHeader: string,
  env: Env,
  baseUrl: string,
  loginUrl: string,
  tokenUrl: string,
): Promise<AuthRecoveryOutcome> {
  if (!account.username || !account.password) {
    const site = new URL(baseUrl).host;
    return {
      ok: false,
      status:
        `登录已失效（HTTP 401，Bearer 访问令牌和 session cookie 均已过期），` +
        `SSO 账号无法自动恢复。请在浏览器重新登录 ${site}，然后二选一更新 ACCOUNTS：` +
        `(a) 复制新的系统访问令牌 accessToken，或 (b) 复制新的 session cookie。` +
        `改好后执行 npx wrangler secret put ACCOUNTS 重新上传。`,
      cookieHeader,
      cookieRenewed: false,
    };
  }

  const login = await loginWithWaf(account, cookieHeader, env, baseUrl, loginUrl);
  if (!login.ok) {
    return {
      ok: false,
      status: `automatic login failed: ${login.status}`,
      cookieHeader: login.cookieHeader,
      cookieRenewed: login.cookieRenewed,
    };
  }

  const tokenRefresh = account.autoAccessToken === false
    ? { cookieHeader: login.cookieHeader, cookieRenewed: false }
    : await generateAccessToken(account, login.cookieHeader, env, baseUrl, tokenUrl);

  return {
    ok: true,
    status: tokenRefresh.accessToken
      ? "automatic login succeeded; access token refreshed"
      : "automatic login succeeded",
    cookieHeader: tokenRefresh.cookieHeader,
    cookieRenewed: login.cookieRenewed || tokenRefresh.cookieRenewed,
    accessToken: tokenRefresh.accessToken,
  };
}

interface LoginOutcome {
  ok: boolean;
  status: string;
  cookieHeader: string;
  cookieRenewed: boolean;
}

async function loginWithWaf(
  account: Account,
  cookieHeader: string,
  env: Env,
  baseUrl: string,
  loginUrl: string,
): Promise<LoginOutcome> {
  let cookie = cookieHeader;
  let cookieRenewed = false;
  let first = await loginCall(loginUrl, account, cookie, baseUrl);
  const renewed1 = mergeSetCookieIntoHeader(cookie, first.headers);
  if (renewed1) {
    cookie = renewed1;
    cookieRenewed = true;
  }

  if (isWafChallenge(first.body)) {
    const solved = solveChallengeIntoCookie(first.body, first.headers, cookie, env, "login");
    if (!solved.cookieHeader) {
      return {
        ok: false,
        status: solved.error ?? "WAF challenge could not be solved during login",
        cookieHeader: cookie,
        cookieRenewed,
      };
    }
    cookie = solved.cookieHeader;
    first = await loginCall(loginUrl, account, cookie, baseUrl);
    const renewed2 = mergeSetCookieIntoHeader(cookie, first.headers);
    if (renewed2) {
      cookie = renewed2;
      cookieRenewed = true;
    }
  }

  const parsed = safeJson(first.body);
  const message = pickString(parsed, ["message", "msg"]) ?? "";
  const success = pickBool(parsed, ["success"]) ?? false;
  const require2fa = pickNestedBool(parsed, ["data", "require_2fa"]) ?? false;
  const loginUserId = pickNestedNumber(parsed, ["data", "id"]);

  if (!success) {
    return {
      ok: false,
      status: `HTTP ${first.status}${message ? `: ${message}` : ""}`,
      cookieHeader: cookie,
      cookieRenewed,
    };
  }
  if (require2fa) {
    return {
      ok: false,
      status: "account requires 2FA; password-only automatic login is not possible",
      cookieHeader: cookie,
      cookieRenewed,
    };
  }
  if (loginUserId !== undefined && String(loginUserId) !== account.userId) {
    return {
      ok: false,
      status: `login returned userId ${loginUserId}, expected ${account.userId}`,
      cookieHeader: cookie,
      cookieRenewed,
    };
  }

  console.log(`[${account.name}] automatic login succeeded`);
  return { ok: true, status: "login succeeded", cookieHeader: cookie, cookieRenewed };
}

async function loginCall(
  url: string,
  account: Account,
  cookieHeader: string,
  baseUrl: string,
): Promise<ResponseFetch> {
  const origin = new URL(baseUrl).origin;
  const body = JSON.stringify({ username: account.username, password: account.password });
  return rawFetch(
    url,
    "POST",
    {
      Cookie: cookieHeader,
      "User-Agent": account.userAgent ?? DEFAULT_UA,
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      Referer: `${origin}/login`,
      Origin: origin,
    },
    body,
  );
}

interface TokenRefreshOutcome {
  cookieHeader: string;
  cookieRenewed: boolean;
  accessToken?: string;
}

async function maybeGenerateAccessToken(
  account: Account,
  cookieHeader: string,
  env: Env,
  baseUrl: string,
  tokenUrl: string,
): Promise<TokenRefreshOutcome> {
  if (account.autoAccessToken === false) {
    return { cookieHeader, cookieRenewed: false };
  }
  // Only bootstrap a token when none is in effect. GET /api/user/token
  // INVALIDATES the previous system access token, so rotating it after every
  // successful check-in would break anything else using that token. A token
  // that rots is handled by the auth-failure path (re-login + regenerate).
  if (account.accessToken) {
    return { cookieHeader, cookieRenewed: false };
  }
  return generateAccessToken(account, cookieHeader, env, baseUrl, tokenUrl);
}

async function generateAccessToken(
  account: Account,
  cookieHeader: string,
  env: Env,
  baseUrl: string,
  tokenUrl: string,
): Promise<TokenRefreshOutcome> {
  const out = await apiCallWithWaf(tokenUrl, "GET", account, cookieHeader, env, baseUrl);
  const parsed = safeJson(out.response.body);
  const accessToken = pickString(parsed, ["data"]);
  const success = pickBool(parsed, ["success"]) ?? false;

  if (out.response.status !== 200 || !success || !accessToken) {
    console.warn(
      `[${account.name}] access token generation skipped: HTTP ${out.response.status} ` +
        `body=${truncate(out.response.body, 200)}`,
    );
    return { cookieHeader: out.cookieHeader, cookieRenewed: out.cookieRenewed };
  }

  await env.CHECKIN_KV.put(renewedAccessTokenKey(account.name), accessToken);
  console.log(`[${account.name}] access token cached in KV`);
  return {
    cookieHeader: out.cookieHeader,
    cookieRenewed: out.cookieRenewed,
    accessToken,
  };
}

function solveChallengeIntoCookie(
  body: string,
  headers: Headers,
  cookieHeader: string,
  env: Env,
  logContext = "",
): { cookieHeader?: string; error?: string } {
  const arg1 = extractArg1(body);
  if (!arg1) return { error: "WAF challenge detected but arg1 not extractable" };
  let acwValue: string;
  try {
    acwValue = solveAcwScV2(arg1, parseUnsbox(env.ACW_UNSBOX), env.ACW_XOR_HEX || undefined);
  } catch (err) {
    return { error: `WAF solver failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  let cookie = cookieHeader;
  const wafCookies = setCookiesAsMap(headers);
  for (const [n, v] of Object.entries(wafCookies)) {
    cookie = mergeCookie(cookie, n, v);
  }
  cookie = mergeCookie(cookie, "acw_sc__v2", acwValue);
  console.log(
    `WAF challenge solved${logContext ? ` (${logContext})` : ""}: arg1=${arg1} ` +
      `acw=${acwValue} extras=[${Object.keys(wafCookies).join(",")}]`,
  );
  return { cookieHeader: cookie };
}

function isAuthFailure(status: number, parsed: unknown, message: string): boolean {
  if (status === 401 || status === 403) return true;
  const success = pickBool(parsed, ["success"]);
  if (success !== false) return false;
  return containsAny(message.toLowerCase(), [
    "token",
    "access",
    "auth",
    "login",
    "logged",
    "user id",
    "\u672a\u767b\u5f55",
    "\u767b\u5f55",
    "\u4ee4\u724c",
    "\u65e0\u6548",
    "\u7528\u6237",
  ]);
}

// ---------------------------------------------------------------------------
// Step 1: WAF warm-up.
// ---------------------------------------------------------------------------

interface WafWarmupOutcome {
  cookieHeader: string;
  fatal?: string;
  httpStatus: number;
  bodyBytes: number;
  excerpt?: string;
}

async function wafWarmup(
  account: Account,
  startingCookie: string,
  env: Env,
  baseUrl: string,
): Promise<WafWarmupOutcome> {
  const first = await fetchPage(baseUrl, account, startingCookie);
  let cookieHeader = startingCookie;

  if (!isWafChallenge(first.body)) {
    // First response wasn't a challenge — no warm-up needed.
    return { cookieHeader, httpStatus: first.status, bodyBytes: first.bodyBytes };
  }

  if (!extractArg1(first.body)) {
    return {
      cookieHeader,
      fatal: "WAF challenge detected but arg1 not extractable",
      httpStatus: first.status,
      bodyBytes: first.bodyBytes,
      excerpt: truncate(first.body, MAX_EXCERPT_LEN),
    };
  }

  // The WAF re-issues challenges intermittently even after a correct solve,
  // so verify up to MAX_WAF_RESOLVES times. If a challenge STILL persists we
  // do NOT fail here — the solved cookie may still pass later API calls
  // (challenge issuance has a random component), and the API layer re-solves
  // on its own too.
  let response = first;
  for (let solve = 1; solve <= MAX_WAF_RESOLVES; solve++) {
    const solved = solveChallengeIntoCookie(response.body, response.headers, cookieHeader, env);
    if (!solved.cookieHeader) {
      return {
        cookieHeader,
        fatal: solved.error ?? "WAF challenge could not be solved during warm-up",
        httpStatus: response.status,
        bodyBytes: response.bodyBytes,
        excerpt: truncate(response.body, MAX_EXCERPT_LEN),
      };
    }
    cookieHeader = solved.cookieHeader;
    response = await fetchPage(baseUrl, account, cookieHeader, { referer: baseUrl });
    const renewed = mergeSetCookieIntoHeader(cookieHeader, response.headers);
    if (renewed) cookieHeader = renewed;
    if (!isWafChallenge(response.body)) {
      return { cookieHeader, httpStatus: response.status, bodyBytes: response.bodyBytes };
    }
  }

  console.warn(
    `[${account.name}] WAF challenge persisted after ${MAX_WAF_RESOLVES} solves — ` +
      `proceeding anyway; API layer will keep re-solving`,
  );
  return { cookieHeader, httpStatus: response.status, bodyBytes: response.bodyBytes };
}

// ---------------------------------------------------------------------------
// HTTP helpers — separate page fetch (HTML, no special headers) and API call
// (JSON, sets `new-api-user` and proper Referer/Origin).
// ---------------------------------------------------------------------------

interface ResponseFetch {
  status: number;
  body: string;
  bodyBytes: number;
  headers: Headers;
}

async function fetchPage(
  url: string,
  account: Account,
  cookieHeader: string,
  extra?: { referer?: string },
): Promise<ResponseFetch> {
  return rawFetch(url, "GET", {
    Cookie: cookieHeader,
    "User-Agent": account.userAgent ?? DEFAULT_UA,
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    // Chrome client hints / fetch-metadata — real browsers always send these;
    // their absence is a common WAF bot signal.
    "sec-ch-ua": DEFAULT_SEC_CH_UA,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-dest": "document",
    "sec-fetch-mode": "navigate",
    "sec-fetch-site": extra?.referer ? "same-origin" : "none",
    "upgrade-insecure-requests": "1",
    ...(extra?.referer ? { Referer: extra.referer } : {}),
  });
}

async function apiCall(
  url: string,
  method: "GET" | "POST",
  account: Account,
  cookieHeader: string,
  baseUrl: string,
  options?: { body?: string },
): Promise<ResponseFetch> {
  const origin = new URL(baseUrl).origin;
  const headers: Record<string, string> = {
    Cookie: cookieHeader,
    "User-Agent": account.userAgent ?? DEFAULT_UA,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Cache-Control": "no-store",
    "new-api-user": account.userId,
    Referer: `${origin}/console`,
    Origin: origin,
    // Chrome client hints / fetch-metadata for an XHR-style same-origin call.
    "sec-ch-ua": DEFAULT_SEC_CH_UA,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-origin",
  };
  // When a long-lived system access token is configured, authenticate with it
  // (Authorization: Bearer <token>) so we don't depend on the session cookie,
  // which on some New-API sites expires within 1-2 days. New-API falls back to
  // the access token when the session cookie is absent/expired.
  if (account.accessToken) {
    headers["Authorization"] = `Bearer ${account.accessToken}`;
  }
  if (method === "POST") {
    if (options?.body !== undefined) {
      // JSON body (password login). Let the runtime compute Content-Length.
      headers["Content-Type"] = "application/json";
    } else {
      headers["Content-Length"] = "0";
    }
  }
  return rawFetch(url, method, headers, options?.body);
}

/**
 * apiCall, but if the response body is a WAF challenge, solve it, merge the
 * resulting acw_sc__v2 (and any new WAF cookies), then retry. Returns the
 * final response plus the (possibly mutated) cookie header.
 *
 * The WAF re-issues challenges intermittently even when a valid acw_sc__v2
 * cookie is presented, and each challenge carries a FRESH arg1 — so a solved
 * cookie can be stale one request later. We therefore re-solve up to
 * MAX_WAF_RESOLVES times, each time extracting the newest arg1, before giving
 * up and letting the caller (outer retry loop) handle it.
 */
async function apiCallWithWaf(
  url: string,
  method: "GET" | "POST",
  account: Account,
  cookieHeader: string,
  env: Env,
  baseUrl: string,
  options?: { body?: string },
): Promise<{ response: ResponseFetch; cookieHeader: string; cookieRenewed: boolean }> {
  let cookieRenewed = false;
  let cookie = cookieHeader;

  let response = await apiCall(url, method, account, cookie, baseUrl, options);
  const renewed1 = mergeSetCookieIntoHeader(cookie, response.headers);
  if (renewed1) {
    cookie = renewed1;
    cookieRenewed = true;
  }

  for (let solve = 1; solve <= MAX_WAF_RESOLVES && isWafChallenge(response.body); solve++) {
    const solved = solveChallengeIntoCookie(
      response.body,
      response.headers,
      cookie,
      env,
      `${method} ${url}`,
    );
    if (!solved.cookieHeader) break;
    cookie = solved.cookieHeader;
    response = await apiCall(url, method, account, cookie, baseUrl, options);
    const renewed = mergeSetCookieIntoHeader(cookie, response.headers);
    if (renewed) {
      cookie = renewed;
      cookieRenewed = true;
    }
  }
  return { response, cookieHeader: cookie, cookieRenewed };
}

async function rawFetch(
  url: string,
  method: "GET" | "POST",
  headers: Record<string, string>,
  requestBody?: string,
): Promise<ResponseFetch> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let resp: Response;
  try {
    resp = await fetch(url, {
      method,
      headers,
      body: requestBody,
      redirect: "follow",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
  }
  const body = await resp.text();
  const bodyBytes = new TextEncoder().encode(body).byteLength;
  return { status: resp.status, body, bodyBytes, headers: resp.headers };
}

// ---------------------------------------------------------------------------
// Set-Cookie parsing and merge
// ---------------------------------------------------------------------------

function mergeSetCookieIntoHeader(
  currentCookieHeader: string,
  headers: Headers,
): string | undefined {
  const setCookieList = readSetCookies(headers);
  if (setCookieList.length === 0) return undefined;

  const current = parseCookieHeader(currentCookieHeader);
  let changed = false;

  for (const sc of setCookieList) {
    const eq = sc.indexOf("=");
    if (eq <= 0) continue;
    const name = sc.slice(0, eq).trim();
    const rest = sc.slice(eq + 1);
    const semi = rest.indexOf(";");
    const value = (semi < 0 ? rest : rest.slice(0, semi)).trim();

    // Only merge cookies that are part of the Cookie header we sent.
    if (!(name in current)) continue;

    if (current[name] !== value) {
      current[name] = value;
      changed = true;
    }
  }

  if (!changed) return undefined;
  return Object.entries(current)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function setCookiesAsMap(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const sc of readSetCookies(headers)) {
    const eq = sc.indexOf("=");
    if (eq <= 0) continue;
    const name = sc.slice(0, eq).trim();
    const rest = sc.slice(eq + 1);
    const semi = rest.indexOf(";");
    out[name] = (semi < 0 ? rest : rest.slice(0, semi)).trim();
  }
  return out;
}

function readSetCookies(headers: Headers): string[] {
  const h = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof h.getSetCookie === "function") return h.getSetCookie();
  const raw = headers.get("set-cookie");
  if (!raw) return [];
  return raw.split(/,(?=\s*[A-Za-z0-9_\-]+=)/);
}

function parseCookieHeader(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return out;
}

function mergeCookie(header: string, name: string, value: string): string {
  const parts = header
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean);
  let found = false;
  const out: string[] = [];
  for (const p of parts) {
    const eq = p.indexOf("=");
    if (eq <= 0) {
      out.push(p);
      continue;
    }
    if (p.slice(0, eq) === name) {
      out.push(`${name}=${value}`);
      found = true;
    } else {
      out.push(p);
    }
  }
  if (!found) out.push(`${name}=${value}`);
  return out.join("; ");
}

// ---------------------------------------------------------------------------
// Cookie age analysis
// ---------------------------------------------------------------------------

export function analyzeCookieAge(cookieHeader: string): {
  daysLeft: number | undefined;
  expiringSoon: boolean;
} {
  const cookies = parseCookieHeader(cookieHeader);
  const session = cookies["session"];
  if (!session) return { daysLeft: undefined, expiringSoon: false };

  let issuedAtUnix: number | undefined;
  try {
    const decoded = atob(session);
    const pipe = decoded.indexOf("|");
    if (pipe > 0) {
      const ts = parseInt(decoded.slice(0, pipe), 10);
      if (!Number.isNaN(ts) && ts > 1_000_000_000 && ts < 10_000_000_000) {
        issuedAtUnix = ts;
      }
    }
  } catch {
    /* ignore */
  }
  if (issuedAtUnix === undefined) return { daysLeft: undefined, expiringSoon: false };

  const expiryMs = (issuedAtUnix + COOKIE_LIFETIME_DAYS * 86_400) * 1000;
  const msLeft = expiryMs - Date.now();
  const daysLeft = Math.max(0, Math.round(msLeft / 86_400_000));
  return { daysLeft, expiringSoon: daysLeft <= COOKIE_WARN_DAYS };
}

// ---------------------------------------------------------------------------
// JSON / config helpers
// ---------------------------------------------------------------------------

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** A real New-API response is JSON. If the body looks like an HTML page
 *  (parked/expired-domain page, CDN error, etc.), the target site is almost
 *  certainly dead or has moved. */
function isHtmlResponse(body: string): boolean {
  const head = body.slice(0, 512).trimStart().toLowerCase();
  return (
    head.startsWith("<!doctype") ||
    head.startsWith("<html") ||
    head.includes("<title") ||
    head.startsWith("<?xml")
  );
}

/** Convert a thrown fetch/TLS error into a human-readable "site dead" reason. */
function describeFetchError(err: unknown, base: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  const isTlsOrDns =
    /tls|certificate|hostname|ssl|dns|enotfound|getaddrinfo|fetch failed|network/i.test(msg);
  if (isTlsOrDns) {
    return `目标站点 ${base} 无法访问（TLS/网络错误，域名很可能已失效或变更）— ${msg}`;
  }
  return `目标站点 ${base} 请求异常 — ${msg}`;
}

function pickString(o: unknown, keys: string[]): string | undefined {
  if (!o || typeof o !== "object") return undefined;
  const obj = o as Record<string, unknown>;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string") return v;
  }
  return undefined;
}

function pickBool(o: unknown, keys: string[]): boolean | undefined {
  if (!o || typeof o !== "object") return undefined;
  const obj = o as Record<string, unknown>;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "boolean") return v;
  }
  return undefined;
}

function pickNestedBool(o: unknown, path: string[]): boolean | undefined {
  const v = pickPath(o, path);
  return typeof v === "boolean" ? v : undefined;
}

function pickNestedString(o: unknown, path: string[]): string | undefined {
  const v = pickPath(o, path);
  return typeof v === "string" ? v : undefined;
}

function pickNestedNumber(o: unknown, path: string[]): number | undefined {
  const v = pickPath(o, path);
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function pickPath(o: unknown, path: string[]): unknown {
  let cur = o;
  for (const key of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function containsAny(s: string, needles: string[]): boolean {
  return needles.some((needle) => s.includes(needle));
}

function pickNumber(o: unknown, keys: string[]): number | undefined {
  if (!o || typeof o !== "object") return undefined;
  const obj = o as Record<string, unknown>;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

/**
 * anyrouter stores quota in 1/500000 of a USD (i.e. quota=12500000 == $25).
 * We can't be 100% sure of the divisor without empirical observation, so
 * we present both raw and a best-guess dollar conversion.
 */
function formatQuota(quota: number): string {
  // Common new-api convention: 1 unit = 1/500000 USD.
  const usd = quota / 500_000;
  return `$${usd.toFixed(2)} (raw ${quota})`;
}

/**
 * Resolve an API endpoint URL for an account.
 *   - If the account specifies a per-account path, use it (relative to base).
 *   - Else if the account targets a custom site (baseUrl set), use the default
 *     New-API path under that base (global env overrides are anyrouter-only).
 *   - Else (default anyrouter site) honor the global env override if present.
 */
function resolveApiUrl(
  base: string,
  perAccountPath: string | undefined,
  isCustomSite: boolean,
  globalOverride: string | undefined,
  defaultPath: string,
): string {
  if (perAccountPath) return new URL(perAccountPath, base).toString();
  if (isCustomSite) return new URL(defaultPath, base).toString();
  return globalOverride ?? new URL(defaultPath, base).toString();
}

function parseUnsbox(raw: string | undefined): number[] | undefined {
  if (!raw) return undefined;
  const parts = raw.split(",").map((s) => parseInt(s.trim(), 10));
  if (parts.length !== 40 || parts.some((n) => Number.isNaN(n))) {
    console.warn(`ACW_UNSBOX must be 40 comma-separated ints; falling back to default`);
    return undefined;
  }
  return parts;
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n) + `... [+${s.length - n} chars]`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
