# anyrouter-checkin

Daily auto check-in for [anyrouter.top](https://anyrouter.top) (Claude Code 免费共享平台), running on Cloudflare Workers' free tier.

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/wujunjr/anyrouter-checkin)

**What it does:** Every morning at 08:10 Beijing time, signs in to anyrouter.top for one or more accounts, then sends a Feishu (Lark) notification with each account's balance.

**Why it's interesting:** anyrouter sits behind Aliyun WAF's `acw_sc__v2` JavaScript challenge and the real check-in is a JSON API call gated by both session cookie and a `new-api-user` header. This repo includes:

- A pure-TypeScript reimplementation of the Aliyun acw_sc__v2 challenge solver (no headless browser, runs in a Worker)
- Auto-renewal of session cookies via the server's rolling `Set-Cookie`
- Cookie expiry tracking with a "expiring soon" warning in the Feishu message
- Multi-account JSON config — adding a third account is one secret update, zero code changes
- Free forever: Cloudflare Workers free tier covers 100,000 invocations/day and Cron Triggers

---

## 5-minute deployment

Skip ahead to [Detailed setup](#detailed-setup) if anything below is unclear.

```bash
# Prerequisites: Cloudflare account, Node 20+, a Feishu group with a custom-bot webhook
git clone https://github.com/wujunjr/anyrouter-checkin.git
cd anyrouter-checkin
npm install
npx wrangler login

# Create the KV namespace (paste the printed id into wrangler.toml)
npx wrangler kv namespace create CHECKIN_KV

# Set secrets
echo '[{"name":"me","userId":"<your numeric userId>","cookie":"session=<your-session-cookie>"}]' \
  | npx wrangler secret put ACCOUNTS
echo 'https://open.feishu.cn/open-apis/bot/v2/hook/<your-uuid>' \
  | npx wrangler secret put FEISHU_WEBHOOK_URL
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))" \
  | npx wrangler secret put MANUAL_TRIGGER_KEY

# Deploy
npx wrangler deploy

# Verify
curl "https://anyrouter-checkin.<your-subdomain>.workers.dev/trigger?key=<the-hex-from-above>"
```

If the curl returns `{"ok":true,"balance":"$25.00 ...","status":"Signed in successfully — OK"}`, you're done. Tomorrow at 08:10 Beijing time it runs automatically.

---

## How it works

```
                  ┌────────────────────────────────────────────────────┐
 Cron Trigger     │                                                    │
 (UTC 00:10)      │  Cloudflare Worker                                 │
       │          │                                                    │
       ▼          │  ┌─────────────────┐    ┌──────────────────────┐   │
 ┌─────────┐      │  │ For each account│    │ KV: renewed cookie   │   │
 │ accounts│──────┼──▶│ from ACCOUNTS  │◀──▶│ KV: today's success  │   │
 │ secret  │      │  └────┬────────────┘    └──────────────────────┘   │
 └─────────┘      │       │                                            │
                  │       │ 1. GET / (warm up WAF challenge)           │
                  │       │ 2. POST /api/user/sign_in                  │
                  │       │ 3. GET  /api/user/self  (read balance)     │
                  │       │                                            │
                  │       ▼                                            │
                  │  ┌────────────────────┐                            │
                  │  │ Feishu webhook     │──────▶ your group          │
                  │  └────────────────────┘                            │
                  └────────────────────────────────────────────────────┘
```

### The three HTTP requests, in detail

1. **Warm-up GET to `https://anyrouter.top/`.** Returns the Aliyun WAF JavaScript challenge: `var arg1='...';` + obfuscated code that sets `document.cookie = "acw_sc__v2=..."` and reloads. The Worker reproduces the algorithm in `src/waf.ts` (permutation table + XOR) and merges `acw_sc__v2`, `acw_tc`, `cdn_sec_tc` into the Cookie header.
2. **POST `/api/user/sign_in`** with `new-api-user: <userId>` header. This is the actual check-in. The server responds `{"success":true,"message":""}`. If it instead returns another WAF challenge, the inner `apiCallWithWaf` wrapper re-solves and retries once.
3. **GET `/api/user/self`** to read the post-check-in `quota` field, which goes into the notification message as the human-friendly balance.

Up to 5 outer attempts with exponential backoff (1s, 2.5s, 5s, 8s). Cron fires three times each morning (08:10, 08:40, 09:30 Beijing time); KV records daily success so retry cron passes skip accounts that already finished.

### Cookie auto-renewal

Every response is scanned for `Set-Cookie`. When the server sends a refreshed `session=`, the new value is merged into the Cookie header and written to `cookie:<account>` in KV. The next run prefers the KV-stored cookie over the bootstrap one in `ACCOUNTS`. anyrouter uses rolling expiry, so in practice the cookie should never actually expire.

The session value also carries an issuance timestamp; the Worker decodes it (`atob`) to compute days remaining and adds a ⏰ flag to the Feishu message when fewer than 3 days are left, so you have time to refresh the cookie before it dies.

---

## Detailed setup

### 1. Get your session cookie

1. Open https://anyrouter.top in a browser (VPN required from inside China) and log in.
2. Open DevTools → **Application** tab → **Cookies** → `https://anyrouter.top`.
3. Find the row named `session`. Copy its full `Value` (it's a long base64-ish string).

### 2. Get your `userId` (the `new-api-user` header)

1. With the same browser still logged in, open DevTools → **Network** tab.
2. Refresh anyrouter.top. In the filter bar, type `api`.
3. Click any of the `/api/...` requests in the list.
4. Look at the **Request Headers** section. Find `new-api-user: <number>`. That number is your `userId`.

It's typically 5–6 digits. Save it as a string when writing the ACCOUNTS JSON below.

### 3. Set up Feishu webhook

Two flavors are supported. The Worker auto-detects which to use from the URL.

**Custom bot (recommended for personal use).** In a group: top-right menu → 设置 → 群机器人 → 添加机器人 → 自定义机器人. Optionally enable 签名校验 and copy the secret. The webhook URL looks like `https://open.feishu.cn/open-apis/bot/v2/hook/<uuid>`. The Worker sends a rich interactive card with green/red status, per-account details, and the cookie-expiry warning.

**Feishu Flow / 飞书流程.** If your URL is `https://www.feishu.cn/flow/api/trigger-webhook/<id>`, the Worker sends a flat JSON object whose top-level fields you can reference inside the Flow:

| Field | Meaning |
|---|---|
| `title` | e.g. "✅ anyrouter 签到 2/2" |
| `message` | multi-line per-account summary with balance |
| `status` | `success` / `failure` / `partial` |
| `ok` | true if every account succeeded |
| `okCount` / `failCount` / `total` | counts |
| `accounts[]` | per-account details: `name`, `ok`, `status`, `balance`, `cookieDaysLeft`, etc. |
| `cookieExpiringSoon` | true if any account's cookie ≤ 3 days from expiry |

In the Flow's notification node, reference whichever field is most useful — `{{message}}` for a clean summary, or the full incoming JSON for diagnostics.

### 4. Create the KV namespace

```bash
npx wrangler kv namespace create CHECKIN_KV
```

It prints:

```
[[kv_namespaces]]
binding = "CHECKIN_KV"
id = "abcd1234ef5678..."
```

Copy the `id` into `wrangler.toml` (replace `REPLACE_WITH_KV_NAMESPACE_ID`).

### 5. Set secrets

Each secret is one command. Pipe values via stdin to avoid putting them on the command line (where they'd be visible in shell history).

```bash
# Accounts — one JSON array entry per account
echo '[
  {"name":"alice", "userId":"172222", "cookie":"session=AAA"},
  {"name":"bob",   "userId":"171765", "cookie":"session=BBB"}
]' | npx wrangler secret put ACCOUNTS

# Feishu webhook (Custom Bot or Flow URL — both work)
echo "https://open.feishu.cn/open-apis/bot/v2/hook/your-uuid" \
  | npx wrangler secret put FEISHU_WEBHOOK_URL

# Optional: Feishu signing secret (only for Custom Bot with signature verification)
echo "your-feishu-signing-secret" | npx wrangler secret put FEISHU_WEBHOOK_SECRET

# Manual trigger key — pick a long random string
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))" \
  | npx wrangler secret put MANUAL_TRIGGER_KEY
```

**PowerShell users:** replace `echo ... |` with `Get-Content file.txt -Raw | ...`, or use `'json string' | npx wrangler secret put NAME` (single-quoted to avoid PowerShell variable expansion).

### 6. Deploy and verify

```bash
npx wrangler deploy
```

Note the deployed URL (e.g. `https://anyrouter-checkin.your-subdomain.workers.dev`).

Trigger a manual run to confirm everything works:

```bash
curl "https://anyrouter-checkin.your-subdomain.workers.dev/trigger?key=<your-MANUAL_TRIGGER_KEY>"
```

Expected result: a JSON array with `"ok": true` and a `"balance"` field for each account, plus a Feishu message arriving in seconds.

---

## Day-to-day operations

### Add a new account

Re-upload the `ACCOUNTS` secret with one more JSON entry. No code change, no redeploy.

```bash
echo '[
  {"name":"alice","userId":"172222","cookie":"session=AAA"},
  {"name":"bob","userId":"171765","cookie":"session=BBB"},
  {"name":"carol","userId":"180001","cookie":"session=CCC"}
]' | npx wrangler secret put ACCOUNTS
```

### Refresh an expired cookie

When the ⏰ warning appears in Feishu (or you see `Cookie likely expired` errors), grab a fresh `session` cookie via DevTools and run `wrangler secret put ACCOUNTS` again with the updated JSON. Also clear the KV-cached cookie so the new one takes effect immediately:

```bash
npx wrangler kv key delete "cookie:alice" --binding CHECKIN_KV
```

In practice the rolling-renewal mechanism (see [How it works](#how-it-works)) keeps cookies fresh as long as the Worker runs at least once every 30 days, so manual rotation should be rare.

### See what happened today

```bash
# Real-time logs (run before triggering a manual check)
npx wrangler tail

# JSON dump of today's KV state — which accounts succeeded?
curl "https://anyrouter-checkin.your-subdomain.workers.dev/status?key=<KEY>"
```

### Manual trigger

```bash
curl "https://anyrouter-checkin.your-subdomain.workers.dev/trigger?key=<KEY>"
```

Manual triggers re-run every account regardless of KV state, useful for debugging.

### CI/CD via GitHub Actions

`.github/workflows/deploy.yml` deploys on push to `main`. Enable by adding two repo secrets:

- `CLOUDFLARE_API_TOKEN` — create at [Cloudflare → API Tokens](https://dash.cloudflare.com/profile/api-tokens) using the **Edit Cloudflare Workers** template.
- `CLOUDFLARE_ACCOUNT_ID` — visible in the right sidebar of any Workers page in the dashboard.

The workflow only pushes code. Secrets (`ACCOUNTS`, `FEISHU_WEBHOOK_URL`, `MANUAL_TRIGGER_KEY`) stay in Cloudflare and are never logged by CI.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `Skipping invalid account entry (need name, cookie, userId)` | ACCOUNTS JSON missing `userId` field | Re-run `wrangler secret put ACCOUNTS` with the field added |
| `WAF challenge persisted after solving` (5 attempts) | Magic tables changed *or* IP-binding tightened | Update `unsbox` / `xorHex` in `src/waf.ts` (see [Updating the WAF tables](#updating-the-waf-tables) below); usually a transient WAF glitch — retry in 10 minutes |
| `sign_in HTTP 401/403` | Session cookie expired or `userId` wrong | Re-fetch cookie from browser; verify `new-api-user` header matches in DevTools |
| `sign_in HTTP 200` with `success: false` and message `"已签到"` | Already signed in today — not an error | No action; balance still reported correctly |
| `balance` field missing in result JSON | `/api/user/self` returned an unexpected shape | Inspect `wrangler tail` output for the `user/self HTTP 200 body=...` line and adjust field-name lookup in `checkin.ts` `pickNumber(...)` |
| Feishu webhook returns code 19021 | Wrong `FEISHU_WEBHOOK_SECRET` | Resync the signing secret from the bot settings page |
| Feishu webhook never arrives | Webhook URL wrong, or Flow trigger node has no variables wired | Check `wrangler tail` for `Feishu webhook (flow|bot) delivered: HTTP 200` |
| Cron never fires | Worker not deployed, or cron disabled in dashboard | Check Cloudflare → Workers → your worker → Triggers tab |

### Updating the WAF tables

If anyrouter's WAF deployment changes its tables (very rare), grab a fresh challenge page and read the JS:

```bash
curl --compressed "https://anyrouter.top/" -o challenge.html
```

Inside `challenge.html` find `var m=[0xf,0x23,...]` (40 hex numbers, the `unsbox` table) and `L(0x115)` resolved to a 40-char hex string (the XOR key). Either:

- Patch the defaults in `src/waf.ts` and redeploy, or
- Override at runtime by setting the `ACW_UNSBOX` and `ACW_XOR_HEX` env vars in `wrangler.toml` `[vars]`.

---

## FAQ

**Q: Does this work outside China?**
Cloudflare Workers run in CF's global edge, which is reachable from anyrouter.top with no VPN required. The Worker itself is what hits anyrouter; you only need a VPN/proxy to manually log in and grab the cookie initially.

**Q: Is my cookie safe?**
Cookies live as encrypted Cloudflare Workers Secrets, decrypted only at execution time. They never appear in logs (we log only `name` and HTTP status), CI never sees them, and the repo's `.gitignore` blocks the typical leaks (`accounts.json`, `.dev.vars`). Treat your `session` cookie like a password.

**Q: What does the +$25/day actually look like?**
anyrouter stores quota in 1/500000-USD units. A successful check-in increments your `quota` by 12,500,000 (= $25). The Worker formats this as `$25.00 (raw 12500000)` in the Feishu message.

**Q: Can I sign in to other "new-api" sites (oneapi, etc.)?**
Probably, with two changes: (a) update `ANYROUTER_URL` in `wrangler.toml`, (b) verify the WAF and API shape are the same. The acw_sc__v2 algorithm is shared across many Aliyun-protected sites, but the `new-api-user` header pattern and `/api/user/sign_in` endpoint are specific to the [new-api](https://github.com/QuantumNous/new-api) project's deployments.

**Q: Why Cloudflare Workers and not GitHub Actions / a VPS?**
Workers are free forever for this workload (well within 100k invocations/day), run on edge nodes outside China so no proxy hop is needed, and have built-in cron triggers. GitHub Actions would also work; a VPS is overkill.

**Q: I want to read the message in English / change the timezone / customize the format.**
Most of the customization lives in `src/notify.ts` (Feishu card builder) and `wrangler.toml` (cron schedule, marker strings). The cron format in `wrangler.toml` is UTC; `0 10 * * *` is 08:10 Beijing time.

---

## Project structure

```
src/
  index.ts     # Worker entrypoint (scheduled + fetch handlers + /trigger /status routes)
  checkin.ts   # Per-account flow: WAF warmup → sign_in → user/self
  waf.ts       # Aliyun acw_sc__v2 challenge solver
  notify.ts    # Feishu Custom Bot + Flow webhook payload builders
  types.ts     # Env / Account / CheckinResult interfaces
wrangler.toml                       # Worker config (cron, KV, vars)
.github/workflows/deploy.yml        # GitHub Actions auto-deploy on push to main
.dev.vars.example                   # Template for local-dev secrets
```

About 850 lines of TypeScript total.

---

## License

MIT. Use it, fork it, learn from it. No warranty — if Aliyun changes its WAF algorithm tomorrow and your check-in fails, you get to keep both pieces.

---

## Credits

The Aliyun acw_sc__v2 challenge has been reverse-engineered by many people over the years. This implementation is independent but the algorithm is identical to what's documented at [SergioJune/spider-study](https://github.com/SergioJune/spider-study) and many other repos.
