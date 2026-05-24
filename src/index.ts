import { checkinOne } from "./checkin";
import { notifyFeishu } from "./notify";
import type { Account, CheckinResult, Env } from "./types";

/**
 * Cloudflare Worker entrypoint.
 *
 *   scheduled() — fired by cron triggers in wrangler.toml. Runs check-in for
 *                 every account in parallel; sends one Feishu summary message.
 *
 *   fetch()     — exposes a tiny HTTP surface:
 *                   GET  /            health probe ("ok")
 *                   GET  /trigger     manually run a check-in batch
 *                                     (requires ?key=<MANUAL_TRIGGER_KEY>)
 *                   GET  /status      summary of today's KV state
 *                 Routes other than these return 404.
 */
export default {
  async scheduled(
    event: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    const reason = `cron ${event.cron}`;
    console.log(`Scheduled trigger: ${reason} at ${new Date(event.scheduledTime).toISOString()}`);
    ctx.waitUntil(runBatch(env, "cron"));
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
      const results = await runBatch(env, "manual");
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
// Batch orchestration
// ---------------------------------------------------------------------------

async function runBatch(env: Env, trigger: "cron" | "manual"): Promise<CheckinResult[]> {
  const accounts = parseAccounts(env);
  if (accounts.length === 0) {
    console.error("No accounts configured — set ACCOUNTS secret");
    return [];
  }

  const today = todayKey();

  // Run all accounts in parallel. Promise.allSettled so one failure doesn't
  // hide other accounts' results.
  const tasks = accounts.map((acct) => runOne(acct, env, today, trigger));
  const settled = await Promise.allSettled(tasks);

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

  // Log structured summary (no cookies, no PII beyond account label).
  for (const r of results) {
    const line =
      `[${r.account}] ` +
      (r.skipped
        ? `SKIPPED (already ok today)`
        : `${r.ok ? "OK" : "FAIL"} http=${r.httpStatus} bytes=${r.bodyBytes} ` +
          `attempts=${r.attempts} time=${r.durationMs}ms — ${r.status}`);
    if (r.ok || r.skipped) {
      console.log(line);
    } else {
      console.error(line);
      if (r.excerpt) console.error(`[${r.account}] body excerpt: ${r.excerpt}`);
    }
  }

  // Notify. Only suppress notification when every account was a skip
  // (i.e. retry cron found nothing to do).
  const allSkipped = results.every((r) => r.skipped);
  if (!allSkipped) {
    await notifyFeishu(env, results, trigger);
  } else {
    console.log("All accounts already succeeded today — no notification sent.");
  }

  return results;
}

async function runOne(
  account: Account,
  env: Env,
  today: string,
  trigger: "cron" | "manual",
): Promise<CheckinResult> {
  // Skip if KV says we already succeeded today — but only for cron triggers.
  // Manual triggers always re-run (useful for debugging).
  if (trigger === "cron") {
    const already = await env.CHECKIN_KV.get(kvKey(account.name, today));
    if (already) {
      return {
        account: account.name,
        ok: true,
        status: `Already succeeded today at ${already}`,
        httpStatus: 0,
        bodyBytes: 0,
        durationMs: 0,
        attempts: 0,
        skipped: true,
      };
    }
  }

  const result = await checkinOne(account, env);

  if (result.ok) {
    // 36h TTL — covers timezone weirdness and ensures eventual cleanup.
    await env.CHECKIN_KV.put(
      kvKey(account.name, today),
      new Date().toISOString(),
      { expirationTtl: 60 * 60 * 36 },
    );
  }

  return result;
}

// ---------------------------------------------------------------------------
// Helpers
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
    });
  }
  return out;
}

/** YYYY-MM-DD in Asia/Shanghai (UTC+8). */
function todayKey(): string {
  const now = new Date();
  // Convert to UTC+8 by adding 8h to the UTC components.
  const shifted = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function kvKey(name: string, day: string): string {
  return `success:${name}:${day}`;
}

async function getTodayStatus(env: Env): Promise<Record<string, unknown>> {
  const day = todayKey();
  const accounts = parseAccounts(env);
  const out: Record<string, string | null> = {};
  for (const a of accounts) {
    out[a.name] = await env.CHECKIN_KV.get(kvKey(a.name, day));
  }
  return { day, accounts: out };
}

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
