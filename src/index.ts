import { checkinOne } from "./checkin";
import { notify } from "./notify";
import type { Account, CheckinResult, Env } from "./types";

/**
 * Cloudflare Worker entrypoint.
 *
 *   scheduled() — fired by cron triggers in wrangler.toml.
 *
 *     The check-in time is RANDOMISED per account per day inside the single
 *     morning Beijing window so that accounts (and the same account on
 *     consecutive days) do not hit the site at an identical, fingerprintable
 *     instant. Each account is assigned a target minute derived from a hash
 *     of (date + window + account name) so that:
 *       - it differs from day to day,
 *       - the accounts almost never collide — and an explicit dedup step
 *         guarantees they never share the same minute,
 *       - every cron fire during the same window agrees on the same target.
 *
 *     Cron fires once per minute across the window. On each fire we attempt
 *     only accounts whose target minute has arrived and that have not yet
 *     succeeded that day (state in KV). A failed attempt is retried on later
 *     minutes, capped at MAX_DAILY_ROUNDS rounds/window to avoid hammering
 *     the site when a cookie has expired. Window fires send NO notification.
 *
 *     The last cron minute of the window (finalizeMin) sends one consolidated
 *     ServerChan summary instead of checking in.
 *
 *     Night window removed 2026-08-30: the WAF fix made sign-in reliable, so
 *     one attempt window per day is enough. Old result:night:* KV entries
 *     expire via their 36h TTL.
 *
 *   fetch() — tiny HTTP surface:
 *       GET /          health probe ("ok")
 *       GET /trigger   manually run a check-in batch now (requires ?key=…)
 *       GET /status    today's per-account target time + KV state (requires ?key=…)
 */

// ---------------------------------------------------------------------------
// Check-in window (Beijing time, expressed as minutes-of-day).
// Keep in sync with the cron entries in wrangler.toml. The whole window must
// fit inside one UTC hour so a single cron expression can cover it — Workers
// Free allows only 5 cron triggers per ACCOUNT (shared across all workers).
// ---------------------------------------------------------------------------
interface ScheduleWindow {
  id: "morning" | "night";
  label: string;
  startMin: number;
  endMin: number;
  /** Beijing minutes-of-day at which this window's consolidated summary is
   *  sent. The finalize minute is ALWAYS the last minute covered by the
   *  window's cron expression — fires that land on it notify instead of
   *  checking in. */
  finalizeMin: number;
  windowCrons: string[];
}

const SCHEDULE_WINDOWS: ScheduleWindow[] = [
  {
    id: "morning",
    label: "morning",
    startMin: 8 * 60 + 0,
    endMin: 8 * 60 + 22,
    finalizeMin: 8 * 60 + 23,
    windowCrons: ["0-23 0 * * *"],
  },
];

/** Max failed attempt-rounds per account per schedule window. Each round is one
 *  checkinOne() call (which itself retries up to 5x internally with backoff).
 *  Keeps failure-path traffic modest without extra cron expressions. */
const MAX_DAILY_ROUNDS = 3;

/** KV TTL — 36h covers timezone edges and ensures eventual cleanup. */
const KV_TTL_SECONDS = 60 * 60 * 36;

export default {
  async scheduled(
    event: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    const schedule = scheduleForCron(event.cron);
    if (!schedule) {
      console.error(`Unknown cron "${event.cron}" - no schedule window configured`);
      return;
    }
    const fireTime = new Date(event.scheduledTime);
    // Crons are shared between the check-in window and the summary minute of
    // their window, so the mode is decided per-fire by the wall clock.
    const isFinalize = nowMinuteBeijing(fireTime) === schedule.window.finalizeMin;
    console.log(
      `Scheduled trigger: cron "${event.cron}" mode=${isFinalize ? "finalize" : "window"} ` +
        `window=${schedule.window.id} at ${fireTime.toISOString()}`,
    );
    ctx.waitUntil(
      isFinalize
        ? finalizeAndNotify(env, schedule.window, fireTime)
        : runWindow(env, schedule.window, fireTime),
    );
  },

  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "") {
      return new Response("ok\n", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    if (url.pathname === "/trigger") {
      const key = url.searchParams.get("key");
      if (!env.MANUAL_TRIGGER_KEY) {
        return text("MANUAL_TRIGGER_KEY not configured", 503);
      }
      if (!key || !safeEqual(key, env.MANUAL_TRIGGER_KEY)) {
        return text("forbidden", 403);
      }
      // Run synchronously so the response includes the result.
      const results = await runManual(env);
      return new Response(JSON.stringify(results, null, 2), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    if (url.pathname === "/status") {
      const key = url.searchParams.get("key");
      if (!env.MANUAL_TRIGGER_KEY || !key || !safeEqual(key, env.MANUAL_TRIGGER_KEY)) {
        return text("forbidden", 403);
      }
      const status = await getTodayStatus(env);
      return new Response(JSON.stringify(status, null, 2), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    return text("not found", 404);
  },
};

// ---------------------------------------------------------------------------
// Window fire — attempt accounts whose target minute has arrived. No notify.
// ---------------------------------------------------------------------------

async function runWindow(
  env: Env,
  schedule: ScheduleWindow,
  fireTime: Date = new Date(),
): Promise<void> {
  const accounts = parseAccounts(env);
  if (accounts.length === 0) {
    console.error("No accounts configured — set ACCOUNTS secret");
    return;
  }

  const day = todayKey(fireTime);
  const targets = assignTargetMinutes(accounts, day, schedule);
  const nowMin = nowMinuteBeijing(fireTime);

  await Promise.allSettled(
    accounts.map(async (acct) => {
      const target = targets.get(acct.name) ?? schedule.startMin;
      const prior = await readStoredResult(env, acct.name, day, schedule.id);

      if (prior?.ok) {
        console.log(
          `[${acct.name}] already OK for ${schedule.id} @${prior.atLocal ?? "?"} — skip`,
        );
        return;
      }
      const anySuccessToday = await readAnyStoredSuccessToday(env, acct.name, day);
      if (anySuccessToday?.ok) {
        console.log(
          `[${acct.name}] already checked in successfully today @${anySuccessToday.atLocal ?? "?"} — skip`,
        );
        return;
      }
      if (nowMin < target) {
        console.log(
          `[${acct.name}] waiting — now ${fmtMinute(nowMin)} < target ${fmtMinute(target)}`,
        );
        return;
      }
      if ((prior?.roundsToday ?? 0) >= MAX_DAILY_ROUNDS) {
        console.log(
          `[${acct.name}] gave up after ${prior?.roundsToday} round(s) today — skip until summary`,
        );
        return;
      }

      const result = await attemptAccount(acct, env, day, schedule.id, prior);
      const line =
        `[${acct.name}] ${schedule.id} ${result.ok ? "OK" : "FAIL"} ` +
        `http=${result.httpStatus} bytes=${result.bodyBytes} ` +
        `round=${result.roundsToday} attempts=${result.attempts} time=${result.durationMs}ms ` +
        `target=${fmtMinute(target)} now=${fmtMinute(nowMin)} — ${result.status}`;
      if (result.ok) {
        console.log(line);
      } else {
        console.error(line);
        if (result.excerpt) console.error(`[${acct.name}] body excerpt: ${result.excerpt}`);
      }
    }),
  );
}

// ---------------------------------------------------------------------------
// Finalize fire — read the window's results from KV, notify once.
// Does NOT make any new check-in request, so all real traffic stays inside the
// 07:45–08:13 window.
// ---------------------------------------------------------------------------

async function finalizeAndNotify(
  env: Env,
  schedule: ScheduleWindow,
  fireTime: Date = new Date(),
): Promise<void> {
  const accounts = parseAccounts(env);
  if (accounts.length === 0) {
    console.error("No accounts configured — set ACCOUNTS secret");
    return;
  }

  const day = todayKey(fireTime);
  const results: CheckinResult[] = [];
  for (const acct of accounts) {
    const stored = await readStoredResult(env, acct.name, day, schedule.id);
    results.push(
      stored ?? {
        account: acct.name,
        ok: false,
        status:
          `${schedule.label} window did not run a check-in (cron may have been skipped; check Workers logs or /status)`,
        httpStatus: 0,
        bodyBytes: 0,
        durationMs: 0,
        attempts: 0,
      },
    );
  }

  for (const r of results) {
    const line = `[${r.account}] FINAL ${schedule.id} ${r.ok ? "OK" : "FAIL"}${
      r.atLocal ? " @" + r.atLocal : ""
    } — ${r.status}`;
    if (r.ok) console.log(line);
    else console.error(line);
  }

  await notify(env, results, "cron", { bucket: schedule.id, day });
}

// ---------------------------------------------------------------------------
// Manual /trigger — attempt every account now, ignoring target time and the
// success gate. Persists results and notifies immediately. For debugging.
// ---------------------------------------------------------------------------

async function runManual(env: Env): Promise<CheckinResult[]> {
  const accounts = parseAccounts(env);
  if (accounts.length === 0) {
    console.error("No accounts configured — set ACCOUNTS secret");
    return [];
  }

  const nowMin = nowMinuteBeijing();
  const activeSchedule = scheduleForMinute(nowMin);
  const resultBucket = activeSchedule?.id ?? "manual";
  const day = todayKey();
  const settled = await Promise.allSettled(
    accounts.map((a) => attemptAccount(a, env, day, resultBucket, null)),
  );

  const results: CheckinResult[] = settled.map((s, i) => {
    if (s.status === "fulfilled") return s.value;
    return {
      account: accounts[i]!.name,
      ok: false,
      status: `Uncaught error: ${s.reason instanceof Error ? s.reason.message : String(s.reason)}`,
      httpStatus: 0,
      bodyBytes: 0,
      durationMs: 0,
      attempts: 0,
    };
  });

  await notify(env, results, "manual");
  return results;
}

// ---------------------------------------------------------------------------
// One check-in attempt + KV persistence
// ---------------------------------------------------------------------------

async function attemptAccount(
  account: Account,
  env: Env,
  day: string,
  resultBucket: string,
  prior: CheckinResult | null,
): Promise<CheckinResult> {
  // Manually-skipped accounts (e.g. Cloudflare WAF blocks Worker egress) get a
  // benign SKIP result instead of a daily FAIL — the report treats it as OK-ish
  // and no check-in request is made.
  if (account.skip) {
    const result: CheckinResult = {
      account: account.name,
      ok: true,
      skipped: true,
      status: "已手动跳过（站点 Cloudflare WAF 拦截 Worker，无法自动签到，请浏览器手动签）",
      httpStatus: 0,
      bodyBytes: 0,
      durationMs: 0,
      attempts: 0,
      atLocal: fmtMinute(nowMinuteBeijing()),
      roundsToday: (prior?.roundsToday ?? 0) + 1,
    };
    try {
      await env.CHECKIN_KV.put(
        kvResultKey(account.name, day, resultBucket),
        JSON.stringify(result),
        { expirationTtl: KV_TTL_SECONDS },
      );
    } catch (err) {
      console.error(
        `KV put failed for ${account.name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return result;
  }

  const result = await checkinOne(account, env);
  result.atLocal = fmtMinute(nowMinuteBeijing());
  result.roundsToday = (prior?.roundsToday ?? 0) + 1;

  try {
    await env.CHECKIN_KV.put(
      kvResultKey(account.name, day, resultBucket),
      JSON.stringify(result),
      { expirationTtl: KV_TTL_SECONDS },
    );
  } catch (err) {
    console.error(
      `KV put failed for ${account.name}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return result;
}

// ---------------------------------------------------------------------------
// Scheduling helpers
// ---------------------------------------------------------------------------

function scheduleForCron(cron: string): { window: ScheduleWindow } | null {
  for (const schedule of SCHEDULE_WINDOWS) {
    if (schedule.windowCrons.includes(cron)) {
      return { window: schedule };
    }
  }
  return null;
}

function scheduleForMinute(minute: number): ScheduleWindow | undefined {
  return SCHEDULE_WINDOWS.find(
    (schedule) => minute >= schedule.startMin && minute <= schedule.endMin,
  );
}

/** FNV-1a 32-bit hash → unsigned int. Deterministic, fast, sync. */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Minutes-of-day in Beijing time (UTC+8) for the given instant. */
function nowMinuteBeijing(d: Date = new Date()): number {
  const shifted = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

/** Format minutes-of-day as "HH:MM". */
function fmtMinute(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/**
 * Deterministically assign each account a target minute inside the window,
 * unique across accounts.
 *
 *   - Same (day, name) → same minute, so every fire during the day agrees.
 *   - Different day or account → different hash → (almost always) different
 *     minute. Collisions are nudged forward to the next free slot, so two
 *     accounts NEVER share a minute.
 *   - Sorted by name first, so dedup is deterministic regardless of the order
 *     accounts appear in the ACCOUNTS secret.
 */
function assignTargetMinutes(
  accounts: Account[],
  day: string,
  schedule: ScheduleWindow,
): Map<string, number> {
  const slots = schedule.endMin - schedule.startMin + 1;
  const used = new Set<number>();
  const out = new Map<string, number>();

  const ordered = [...accounts].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  for (const acct of ordered) {
    let offset = hash32(`${day}:${schedule.id}:${acct.name}`) % slots;
    let guard = 0;
    while (used.has(schedule.startMin + offset) && guard < slots) {
      offset = (offset + 1) % slots;
      guard++;
    }
    const minute = schedule.startMin + offset;
    used.add(minute);
    out.set(acct.name, minute);
  }

  return out;
}

// ---------------------------------------------------------------------------
// Account parsing & KV helpers
// ---------------------------------------------------------------------------

function parseAccounts(env: Env): Account[] {
  if (!env.ACCOUNTS) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(env.ACCOUNTS);
  } catch (err) {
    console.error(
      `ACCOUNTS secret is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.error("ACCOUNTS secret must be a JSON array");
    return [];
  }
  const out: Account[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    if (
      typeof obj.name !== "string" ||
      typeof obj.cookie !== "string" ||
      (typeof obj.userId !== "string" && typeof obj.userId !== "number")
    ) {
      console.error(
        `Skipping invalid account entry (need name, cookie, userId): ${JSON.stringify(item)}`,
      );
      continue;
    }
    out.push({
      name: obj.name,
      cookie: obj.cookie,
      userId: String(obj.userId),
      userAgent: typeof obj.userAgent === "string" ? obj.userAgent : undefined,
      baseUrl: typeof obj.baseUrl === "string" ? obj.baseUrl : undefined,
      signInPath: typeof obj.signInPath === "string" ? obj.signInPath : undefined,
      selfPath: typeof obj.selfPath === "string" ? obj.selfPath : undefined,
      signInMethod:
        obj.signInMethod === "GET" || obj.signInMethod === "POST"
          ? obj.signInMethod
          : undefined,
      accessToken: typeof obj.accessToken === "string" ? obj.accessToken : undefined,
      refreshToken: typeof obj.refreshToken === "string" ? obj.refreshToken : undefined,
      username: typeof obj.username === "string" ? obj.username : undefined,
      password: typeof obj.password === "string" ? obj.password : undefined,
      loginPath: typeof obj.loginPath === "string" ? obj.loginPath : undefined,
      autoAccessToken:
        typeof obj.autoAccessToken === "boolean" ? obj.autoAccessToken : undefined,
      skip: obj.skip === true,
    });
  }
  return out;
}

/** YYYY-MM-DD in Asia/Shanghai (UTC+8). Stable because the check-in window
 *  does not cross a Beijing midnight. */
function todayKey(instant: Date = new Date()): string {
  const shifted = new Date(instant.getTime() + 8 * 60 * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function kvResultKey(name: string, day: string, resultBucket: string): string {
  return `result:${resultBucket}:${name}:${day}`;
}

function legacyKvResultKey(name: string, day: string): string {
  return `result:${name}:${day}`;
}

async function readStoredResult(
  env: Env,
  name: string,
  day: string,
  resultBucket: string,
): Promise<CheckinResult | null> {
  let raw = await env.CHECKIN_KV.get(kvResultKey(name, day, resultBucket));
  if (!raw && resultBucket === "morning") {
    raw = await env.CHECKIN_KV.get(legacyKvResultKey(name, day));
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw) as CheckinResult;
  } catch {
    return null;
  }
}

async function readAnyStoredSuccessToday(
  env: Env,
  name: string,
  day: string,
): Promise<CheckinResult | null> {
  for (const w of SCHEDULE_WINDOWS) {
    const res = await readStoredResult(env, name, day, w.id);
    if (res?.ok) return res;
  }
  const legacyRaw = await env.CHECKIN_KV.get(legacyKvResultKey(name, day));
  if (legacyRaw) {
    try {
      const res = JSON.parse(legacyRaw) as CheckinResult;
      if (res?.ok) return res;
    } catch {
      /* ignore */
    }
  }
  return null;
}

async function getTodayStatus(env: Env): Promise<Record<string, unknown>> {
  const day = todayKey();
  const accounts = parseAccounts(env);
  const windows: Record<string, unknown> = {};

  for (const schedule of SCHEDULE_WINDOWS) {
    const targets = assignTargetMinutes(accounts, day, schedule);
    const out: Record<string, unknown> = {};
    for (const a of accounts) {
      const stored = await readStoredResult(env, a.name, day, schedule.id);
      out[a.name] = {
        targetTime: fmtMinute(targets.get(a.name) ?? schedule.startMin),
        ok: stored?.ok ?? false,
        at: stored?.atLocal ?? null,
        roundsToday: stored?.roundsToday ?? 0,
        status: stored?.status ?? "pending",
      };
    }
    windows[schedule.id] = {
      window: `${fmtMinute(schedule.startMin)}-${fmtMinute(schedule.endMin)}`,
      finalizeTime: fmtMinute(schedule.finalizeMin),
      accounts: out,
    };
  }

  return {
    day,
    nowBeijing: fmtMinute(nowMinuteBeijing()),
    windows,
  };
}

// ---------------------------------------------------------------------------
// Misc helpers
// ---------------------------------------------------------------------------

/** Constant-time string compare to thwart timing attacks on MANUAL_TRIGGER_KEY. */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function text(s: string, status: number): Response {
  return new Response(s + "\n", {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
