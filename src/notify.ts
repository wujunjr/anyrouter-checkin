import type { CheckinResult, Env } from "./types";

/**
 * Feishu notification.
 *
 * Supports three webhook flavors, auto-detected from the URL:
 *
 *   1. Custom Bot — `https://open.feishu.cn/open-apis/bot/v2/hook/<uuid>`
 *      Sends a rich interactive card. Supports HMAC-SHA256 signing via
 *      FEISHU_WEBHOOK_SECRET.
 *      Docs: https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot
 *
 *   2. Feishu Flow / 飞书流程 — `https://www.feishu.cn/flow/api/trigger-webhook/<id>`
 *      Sends a FLAT JSON object whose top-level fields can be referenced
 *      from inside the Flow as variables ($1, $2, etc., or by name depending
 *      on Flow version). We populate a generous set of common field names
 *      (title, message, status, summary, content, results, details) so the
 *      Flow can pick whichever it was configured for. Signing is not
 *      applicable for Flow webhooks.
 *
 *   3. 多维表格工作流 / Base Workflow —
 *      `https://<tenant>.feishu.cn/base/workflow/webhook/event/<id>`
 *      Sends a minimal flat JSON `{ content, ip }`. `content` carries the
 *      full plain-text message (title + per-account lines + trigger footer);
 *      `ip` carries the source IP of the trigger when available (manual
 *      /trigger passes CF-Connecting-IP; cron passes an empty string since a
 *      scheduled event has no client IP). This is the recommended replacement
 *      for the now-deprecated 飞书机器人助手.
 *
 * If FEISHU_WEBHOOK_URL is unset, no notification is sent.
 */
export async function notifyFeishu(
  env: Env,
  results: CheckinResult[],
  trigger: "cron" | "manual",
  sourceIp = "",
): Promise<void> {
  const url = env.FEISHU_WEBHOOK_URL;
  if (!url) {
    console.log("FEISHU_WEBHOOK_URL not set — skipping notification");
    return;
  }

  const flavor = detectFlavor(url);
  const payload =
    flavor === "flow"
      ? buildFlowPayload(results, trigger)
      : flavor === "base"
        ? buildBasePayload(results, trigger, sourceIp)
        : await buildBotPayload(env, results, trigger);

  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const text = await resp.text();
    if (!resp.ok) {
      console.error(`Feishu webhook (${flavor}) failed: HTTP ${resp.status} — ${text}`);
      return;
    }
    // Flow/Base webhooks return their own success shape; Custom Bot returns
    // {"code":0,...}. Treat a JSON `code` that is non-zero as a logical error
    // for any flavor that reports one.
    try {
      const json = JSON.parse(text) as { code?: number; msg?: string };
      if (json.code !== undefined && json.code !== 0) {
        console.error(`Feishu webhook (${flavor}) logical error: ${text}`);
      }
    } catch {
      /* non-JSON response from Flow/Base is normal */
    }
    console.log(`Feishu webhook (${flavor}) delivered: HTTP ${resp.status}`);
  } catch (err) {
    console.error(
      `Feishu webhook request threw: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function detectFlavor(url: string): "bot" | "flow" | "base" {
  if (url.includes("/base/workflow/webhook/event/")) return "base";
  if (url.includes("/flow/api/trigger-webhook/")) return "flow";
  return "bot";
}

// ---------------------------------------------------------------------------
// Feishu Flow payload — a flat JSON with common field names so the Flow
// trigger can pick up whichever variable it was configured for.
// ---------------------------------------------------------------------------

function buildFlowPayload(
  results: CheckinResult[],
  trigger: "cron" | "manual",
): Record<string, unknown> {
  const total = results.length;
  const okCount = results.filter((r) => r.ok || r.skipped).length;
  const failCount = total - okCount;
  const allOk = failCount === 0;

  const expiringSoon = results.filter((r) => r.cookieExpiringSoon);
  const anyExpiringSoon = expiringSoon.length > 0;

  const emoji = allOk ? "✅" : okCount === 0 ? "❌" : "⚠️";
  const warn = anyExpiringSoon ? " ⏰" : "";
  const title = `${emoji}${warn} anyrouter 签到 ${okCount}/${total}`;

  // Per-account one-line summary, joined by newlines.
  const lines = results.map((r) => {
    const tag = r.skipped ? "⏭️ skipped" : r.ok ? "✅ ok" : "❌ fail";
    const detail = r.skipped
      ? "already done today"
      : `${r.status} (HTTP ${r.httpStatus}, ${r.attempts}x, ${r.durationMs}ms)`;
    const extras: string[] = [];
    if (r.balance) extras.push(`balance ${r.balance}`);
    if (r.cookieRenewed) extras.push("cookie renewed");
    if (r.accessTokenRenewed) extras.push("access token renewed");
    if (typeof r.cookieDaysLeft === "number") {
      extras.push(`${r.cookieDaysLeft}d left`);
    }
    const suffix = extras.length ? ` [${extras.join(", ")}]` : "";
    const timeBit = r.ok && r.atLocal ? ` @${r.atLocal}` : "";
    return `[${r.account}] ${tag}${timeBit} — ${detail}${suffix}`;
  });

  // If any cookie is expiring soon, add a loud reminder line at the top.
  if (anyExpiringSoon) {
    const names = expiringSoon
      .map((r) => {
        const d = typeof r.cookieDaysLeft === "number" ? r.cookieDaysLeft : "?";
        return `${r.account} (${d}d)`;
      })
      .join(", ");
    lines.unshift(
      `⏰ Cookie 即将过期 — 请尽快在浏览器重新登录并 wrangler secret put ACCOUNTS：${names}`,
    );
  }
  const message = lines.join("\n");

  const accounts = results.map((r) => ({
    name: r.account,
    ok: r.ok,
    skipped: r.skipped ?? false,
    status: r.status,
    httpStatus: r.httpStatus,
    attempts: r.attempts,
    durationMs: r.durationMs,
    cookieRenewed: r.cookieRenewed ?? false,
    accessTokenRenewed: r.accessTokenRenewed ?? false,
    cookieDaysLeft: r.cookieDaysLeft ?? null,
    cookieExpiringSoon: r.cookieExpiringSoon ?? false,
    balance: r.balance ?? null,
    reward: r.reward ?? null,
  }));

  return {
    title,
    subject: title,
    summary: title,
    message,
    content: message,
    text: message,
    details: message,
    body: message,
    status: allOk ? "success" : okCount === 0 ? "failure" : "partial",
    ok: allOk,
    success: allOk,
    okCount,
    failCount,
    total,
    cookieExpiringSoon: anyExpiringSoon,
    accounts,
    trigger,
    timestamp: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// 多维表格工作流 (Base Workflow) payload — a minimal `{ content, ip }` object.
// `content` is the full plain-text message (title + per-account lines + a
// trigger/timestamp footer) so the Base workflow can forward it as a single
// plain message. `ip` is the source IP of the trigger when available.
// ---------------------------------------------------------------------------

function buildBasePayload(
  results: CheckinResult[],
  trigger: "cron" | "manual",
  sourceIp: string,
): Record<string, unknown> {
  // Reuse the Flow payload's title/message construction so the per-account
  // summary (and the cookie-expiring warning) stays identical across flavors.
  const flow = buildFlowPayload(results, trigger);
  const title = String(flow.title ?? "");
  const message = String(flow.message ?? "");
  const stamp = `Trigger: ${trigger} · ${new Date().toISOString()}`;
  const content = [title, message, stamp].filter(Boolean).join("\n\n");
  return { content, ip: sourceIp };
}

// ---------------------------------------------------------------------------
// Custom Bot payload — interactive card + optional HMAC signing.
// ---------------------------------------------------------------------------

async function buildBotPayload(
  env: Env,
  results: CheckinResult[],
  trigger: "cron" | "manual",
): Promise<Record<string, unknown>> {
  const card = buildCard(results, trigger);
  const payload: Record<string, unknown> = { msg_type: "interactive", card };

  if (env.FEISHU_WEBHOOK_SECRET) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const sign = await feishuSign(timestamp, env.FEISHU_WEBHOOK_SECRET);
    payload.timestamp = timestamp;
    payload.sign = sign;
  }
  return payload;
}

function buildCard(
  results: CheckinResult[],
  trigger: "cron" | "manual",
): Record<string, unknown> {
  const total = results.length;
  const okCount = results.filter((r) => r.ok || r.skipped).length;
  const allOk = okCount === total;

  const anyExpiring = results.some((r) => r.cookieExpiringSoon);

  const titleEmoji = allOk ? "✅" : okCount === 0 ? "❌" : "⚠️";
  const warn = anyExpiring ? " ⏰" : "";
  const titleColor = allOk
    ? anyExpiring
      ? "orange"
      : "green"
    : okCount === 0
      ? "red"
      : "orange";

  const elements: Array<Record<string, unknown>> = [];

  if (anyExpiring) {
    const expiring = results
      .filter((r) => r.cookieExpiringSoon)
      .map((r) => {
        const d = typeof r.cookieDaysLeft === "number" ? r.cookieDaysLeft : "?";
        return `${r.account} (${d}d left)`;
      })
      .join(", ");
    elements.push({
      tag: "div",
      text: {
        tag: "lark_md",
        content: `⏰ **Cookie 即将过期** — 请在浏览器重新登录并运行 \`wrangler secret put ACCOUNTS\`：${escapeMd(expiring)}`,
      },
    });
    elements.push({ tag: "hr" });
  }

  for (const r of results) {
    const emoji = r.skipped ? "⏭️" : r.ok ? "✅" : "❌";
    const cookieBits: string[] = [];
    if (r.cookieRenewed) cookieBits.push("🔄 cookie renewed");
    if (r.accessTokenRenewed) cookieBits.push("access token renewed");
    if (typeof r.cookieDaysLeft === "number") {
      cookieBits.push(
        r.cookieExpiringSoon
          ? `⏰ ${r.cookieDaysLeft}d left`
          : `${r.cookieDaysLeft}d left`,
      );
    }
    const cookieLine = cookieBits.length ? cookieBits.join(" · ") : "";

    const timeBit = r.ok && r.atLocal ? ` · 🕗 ${escapeMd(r.atLocal)}` : "";
    const lines = [
      `${emoji} **${escapeMd(r.account)}**${timeBit} — ${escapeMd(r.status)}`,
      `HTTP ${r.httpStatus} · ${r.bodyBytes}B · ${r.attempts} attempt(s) · ${r.durationMs}ms`,
    ];
    if (cookieLine) lines.push(cookieLine);
    if (r.excerpt) {
      lines.push("```");
      lines.push(escapeMd(r.excerpt).slice(0, 300));
      lines.push("```");
    }
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: lines.join("\n") },
    });
    elements.push({ tag: "hr" });
  }
  if (elements.length > 0 && (elements[elements.length - 1] as { tag: string }).tag === "hr") {
    elements.pop();
  }

  elements.push({
    tag: "note",
    elements: [
      {
        tag: "plain_text",
        content: `Trigger: ${trigger} · ${new Date().toISOString()}`,
      },
    ],
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      title: {
        tag: "plain_text",
        content: `${titleEmoji}${warn} anyrouter 签到 ${okCount}/${total}`,
      },
      template: titleColor,
    },
    elements,
  };
}

async function feishuSign(timestamp: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const keyBytes = enc.encode(`${timestamp}\n${secret}`);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new Uint8Array(0));
  return bufferToBase64(sigBuf);
}

function bufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function escapeMd(s: string): string {
  return s.replace(/\r/g, "");
}
