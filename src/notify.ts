import type { CheckinResult, Env } from "./types";

const NOTIFY_RECEIPT_TTL_SECONDS = 60 * 60 * 72;
const SERVERCHAN_RETRY_DELAYS_MS = [0, 5_000, 15_000];

interface NotifyContext {
  bucket?: string;
  day?: string;
}

interface NotifyReceipt {
  delivered: boolean;
  trigger: "cron" | "manual";
  bucket?: string;
  day: string;
  sentAt: string;
  title: string;
  attempts: number;
  httpStatus: number;
  serverCode?: unknown;
  serverMessage?: string;
  responseExcerpt?: string;
  error?: string;
}

/**
 * Send one consolidated notification through ServerChan.
 *
 * Configure NOTIFY_WEBHOOK_URL with:
 *   https://sctapi.ftqq.com/<SendKey>.send
 */
export async function notify(
  env: Env,
  results: CheckinResult[],
  trigger: "cron" | "manual",
  context: NotifyContext = {},
): Promise<void> {
  const { title, message } = buildPlainMessage(results, trigger);
  const day = context.day ?? todayKey();

  if (!env.NOTIFY_WEBHOOK_URL) {
    console.log("NOTIFY_WEBHOOK_URL not set; skipping ServerChan notification");
    await writeNotifyReceipt(env, {
      delivered: false,
      trigger,
      bucket: context.bucket,
      day,
      sentAt: new Date().toISOString(),
      title,
      attempts: 0,
      httpStatus: 0,
      error: "NOTIFY_WEBHOOK_URL not set",
    });
    return;
  }

  const receipt = await sendServerChan(env.NOTIFY_WEBHOOK_URL, title, message, trigger, {
    bucket: context.bucket,
    day,
  });
  await writeNotifyReceipt(env, receipt);
}

async function sendServerChan(
  url: string,
  title: string,
  message: string,
  trigger: "cron" | "manual",
  context: Required<Pick<NotifyContext, "day">> & Pick<NotifyContext, "bucket">,
): Promise<NotifyReceipt> {
  const body = new URLSearchParams({ title, desp: message }).toString();
  let lastReceipt: NotifyReceipt | null = null;

  for (let i = 0; i < SERVERCHAN_RETRY_DELAYS_MS.length; i++) {
    const delayMs = SERVERCHAN_RETRY_DELAYS_MS[i]!;
    if (delayMs > 0) {
      await sleep(delayMs);
    }

    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body,
      });
      const text = await resp.text();
      const parsed = parseServerChanResponse(text);
      const delivered = resp.ok && parsed.ok;
      const receipt: NotifyReceipt = {
        delivered,
        trigger,
        bucket: context.bucket,
        day: context.day,
        sentAt: new Date().toISOString(),
        title,
        attempts: i + 1,
        httpStatus: resp.status,
        serverCode: parsed.code,
        serverMessage: parsed.message,
        responseExcerpt: text.slice(0, 300),
      };

      if (delivered) {
        console.log(`ServerChan delivered: HTTP ${resp.status}`);
        return receipt;
      }

      lastReceipt = receipt;
      console.error(
        `ServerChan failed: HTTP ${resp.status} code=${String(parsed.code)} - ${
          parsed.message ?? text
        }`,
      );

      if (!isRetryableServerChanFailure(resp.status, parsed.code)) {
        return receipt;
      }
    } catch (err) {
      lastReceipt = {
        delivered: false,
        trigger,
        bucket: context.bucket,
        day: context.day,
        sentAt: new Date().toISOString(),
        title,
        attempts: i + 1,
        httpStatus: 0,
        error: err instanceof Error ? err.message : String(err),
      };
      console.error(`ServerChan request threw: ${lastReceipt.error}`);
    }
  }

  return lastReceipt!;
}

function summarize(results: CheckinResult[]): {
  total: number;
  okCount: number;
  failCount: number;
} {
  const total = results.length;
  const okCount = results.filter((r) => r.ok || r.skipped).length;
  return { total, okCount, failCount: total - okCount };
}

function resultLine(r: CheckinResult): string {
  const state = r.skipped ? "SKIP" : r.ok ? "OK" : "FAIL";
  const parts = [
    `- [${r.account}] ${state}`,
    r.atLocal ? `time ${r.atLocal}` : "",
    r.balance ? `balance ${r.balance}` : "",
    r.reward ? `reward ${r.reward}` : "",
    r.accessTokenRenewed ? "access token renewed" : "",
    r.cookieRenewed ? "cookie renewed" : "",
    typeof r.cookieDaysLeft === "number" && !r.accessTokenRenewed
      ? `cookie ${r.cookieDaysLeft}d left`
      : "",
    `HTTP ${r.httpStatus}`,
    `${r.attempts} attempt(s)`,
    `${r.durationMs}ms`,
    r.status,
  ].filter(Boolean);
  return parts.join(" | ");
}

function buildPlainMessage(
  results: CheckinResult[],
  trigger: "cron" | "manual",
): { title: string; message: string } {
  const { total, okCount, failCount } = summarize(results);
  const status = failCount === 0 ? "OK" : okCount === 0 ? "FAIL" : "PARTIAL";
  const title = `Anyrouter check-in ${status}: ${okCount}/${total}`;
  const lines = results.map(resultLine);

  const expiring = results
    .filter((r) => r.cookieExpiringSoon)
    .map((r) => `${r.account}(${r.cookieDaysLeft ?? "?"}d)`);
  if (expiring.length > 0) {
    lines.unshift(`Cookie expiring soon: ${expiring.join(", ")}`);
  }

  lines.push(`Trigger: ${trigger} | ${new Date().toISOString()}`);
  return { title, message: lines.join("\n") };
}

function parseServerChanResponse(text: string): {
  ok: boolean;
  code?: unknown;
  message?: string;
} {
  try {
    const json = JSON.parse(text) as { code?: unknown; message?: string };
    const numericCode = typeof json.code === "number" ? json.code : Number(json.code);
    const ok = Number.isFinite(numericCode) ? numericCode === 0 : true;
    return { ok, code: json.code, message: json.message };
  } catch {
    return { ok: true };
  }
}

function isRetryableServerChanFailure(httpStatus: number, code: unknown): boolean {
  if (httpStatus === 429 || httpStatus >= 500 || httpStatus === 0) {
    return true;
  }
  const numericCode = typeof code === "number" ? code : Number(code);
  return Number.isFinite(numericCode) && numericCode === 429;
}

async function writeNotifyReceipt(env: Env, receipt: NotifyReceipt): Promise<void> {
  try {
    const scope = receipt.bucket ?? receipt.trigger;
    await env.CHECKIN_KV.put(
      `notify:${scope}:${receipt.day}`,
      JSON.stringify(receipt),
      { expirationTtl: NOTIFY_RECEIPT_TTL_SECONDS },
    );
  } catch (err) {
    console.error(
      `KV put failed for notify receipt: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function todayKey(instant: Date = new Date()): string {
  const shifted = new Date(instant.getTime() + 8 * 60 * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
