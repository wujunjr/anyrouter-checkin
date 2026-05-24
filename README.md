# anyrouter-checkin

Cloudflare Worker that performs the daily anyrouter.top check-in for one or more accounts. Runs on a cron trigger from Cloudflare's edge (no VPN/proxy needed — the request originates from outside China). Sends a Feishu notification with the per-account result.

- **Runtime:** Cloudflare Workers (free tier)
- **Schedule:** 08:10 / 08:40 / 09:30 Beijing time (primary + 2 retries)
- **Credentials:** session cookie per account, stored as a Workers Secret
- **Notifications:** Feishu custom bot (signed)
- **Idempotency:** KV namespace records daily success so retry crons skip accounts already done

## Why "just visit the home page" is enough

anyrouter.top auto-signs you in for the day on any authenticated request to the home page — there is no separate check-in API to call. The Worker GETs `https://anyrouter.top/` with your cookie and looks for a string in the response that only appears when logged in (e.g. "当前余额"). If that marker is present the cookie is valid and check-in happened.

## Cookie lifecycle

anyrouter.top issues a `session` cookie that lasts **~30 days** from when it was created. The cookie value is a gorilla/sessions-style blob whose first base64 field is the unix timestamp of issuance, so the Worker can compute its remaining lifetime without contacting any other service.

The Worker handles the cookie lifecycle in three ways:

1. **Auto-renewal via `Set-Cookie` (方案 B)** — every check-in inspects the response for refreshed cookies. If the server returns an updated `session` (or any cookie we sent), the new value is merged into the Cookie header and saved to KV (key: `cookie:<account>`). The next check-in uses the refreshed cookie automatically. If anyrouter uses rolling expiry (which many gorilla/sessions deployments do), this means the cookie never expires in practice.
2. **Expiry warning** — each notification includes `Nd left` per account. When the remaining lifetime drops to **≤ 3 days**, the title gets a ⏰ flag and a loud reminder line appears at the top of the message.
3. **Manual rotation** — when you see the ⏰ warning, log in to anyrouter in a browser, grab the new `session` cookie (DevTools → Application → Cookies), update `accounts.json`, and run `wrangler secret put ACCOUNTS` again. No code change, no redeploy.

The bootstrap cookie in the `ACCOUNTS` secret is only used until the first renewal lands in KV. After that the KV value takes priority. To force a fresh start (e.g. you put a brand-new cookie into ACCOUNTS), delete the KV entry: `wrangler kv key delete cookie:<account-name> --binding CHECKIN_KV`.

## Adding or rotating accounts

Accounts live as JSON in the single `ACCOUNTS` secret:

```json
[
  { "name": "alice", "cookie": "session=AAA; foo=BBB" },
  { "name": "bob",   "cookie": "session=CCC" }
]
```

To add a third account or rotate a cookie:

```bash
# Write the JSON to a file (do NOT commit it):
$EDITOR accounts.json

# Push to Cloudflare (will prompt and read from stdin):
wrangler secret put ACCOUNTS < accounts.json

# Remove the local copy:
rm accounts.json
```

No code change, no redeploy required.

### How to get a cookie

1. Open https://anyrouter.top in a browser (with VPN if needed) and log in.
2. Open DevTools → Console.
3. Run `document.cookie` and copy the full string.
4. Paste as the `cookie` value in `ACCOUNTS`.

Cookies typically last weeks to months. When notifications show `Cookie likely expired` for an account, re-fetch the cookie and run `wrangler secret put ACCOUNTS` again.

## First-time deployment

### 1. Cloudflare prerequisites

- A free Cloudflare account (you already have one).
- Install Node 20+ and the Wrangler CLI:

  ```bash
  npm install
  npx wrangler login
  ```

### 2. Create the KV namespace

```bash
npx wrangler kv namespace create CHECKIN_KV
```

Wrangler prints something like:

```
[[kv_namespaces]]
binding = "CHECKIN_KV"
id = "abcd1234ef5678..."
```

Copy that `id` into `wrangler.toml` (replace `REPLACE_WITH_KV_NAMESPACE_ID`).

### 3. Set secrets

```bash
# Required: account list (JSON array)
wrangler secret put ACCOUNTS

# Required: Feishu webhook URL
wrangler secret put FEISHU_WEBHOOK_URL

# Optional but recommended: Feishu signing secret
wrangler secret put FEISHU_WEBHOOK_SECRET

# Required for /trigger and /status endpoints — pick a long random string
wrangler secret put MANUAL_TRIGGER_KEY
```

You can generate a random key with:

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

### 4. Set the logged-in marker

Look at the HTML of anyrouter.top **while logged in** (Ctrl+U) and find a short substring that only appears in that state — e.g. `退出登录`, `Logout`, your username, etc.

Edit the `LOGGED_IN_MARKER` value in `wrangler.toml` (it's not a secret because it's a stable feature of the page, not an identifier).

### 5. Deploy

```bash
npx wrangler deploy
```

Your Worker is now live. By default it has a URL like `https://anyrouter-checkin.<your-subdomain>.workers.dev` — note it for the next step.

### 6. Verify

Hit the manual trigger from your machine:

```bash
curl "https://anyrouter-checkin.<your-subdomain>.workers.dev/trigger?key=<MANUAL_TRIGGER_KEY>"
```

You should get a JSON array with one entry per account showing `ok: true`, and a Feishu card should land in your group within a few seconds.

If `ok: false` and the status mentions `Cookie likely expired`, the marker check failed — see Troubleshooting below.

## Feishu bot setup

Two webhook flavors are supported. The Worker auto-detects which to use from the URL.

### Option A: Custom Bot (group robot)

1. In a Feishu group: top-right menu → 设置 → 群机器人 → 添加机器人 → 自定义机器人.
2. Name it (e.g. "签到通知") and add it.
3. In the "安全设置" section, choose **签名校验** and copy the secret.
4. Copy the webhook URL — it will look like `https://open.feishu.cn/open-apis/bot/v2/hook/<uuid>`.
5. Set both:
   - `wrangler secret put FEISHU_WEBHOOK_URL`
   - `wrangler secret put FEISHU_WEBHOOK_SECRET`

Sends a rich interactive card with green/red status per account.

### Option B: Feishu Flow / 飞书流程

If your webhook URL looks like `https://www.feishu.cn/flow/api/trigger-webhook/<id>`, the Worker will send a flat JSON payload at the top level with these fields:

| Field        | Type   | Meaning                                          |
|--------------|--------|--------------------------------------------------|
| `title`      | string | e.g. "✅ anyrouter 签到 2/2"                     |
| `summary`    | string | same as title                                    |
| `subject`    | string | same as title                                    |
| `message`    | string | multi-line per-account summary                   |
| `content`    | string | same as message                                  |
| `text`       | string | same as message                                  |
| `details`    | string | same as message                                  |
| `body`       | string | same as message                                  |
| `status`     | string | `success` / `failure` / `partial`                |
| `ok`         | bool   | true if every account succeeded                  |
| `success`    | bool   | same as ok                                       |
| `okCount`    | int    | accounts that succeeded                          |
| `failCount`  | int    | accounts that failed                             |
| `total`      | int    | total accounts                                   |
| `accounts`   | array  | `[{name, ok, skipped, status, httpStatus, ...}]` |
| `trigger`    | string | `cron` or `manual`                               |
| `timestamp`  | string | ISO 8601                                         |

When designing the Flow, reference whichever of these field names matches your trigger node's variable definitions. Most Flow templates accept `title` + `content` or `message`.

Signing is not used for Flow webhooks — leave `FEISHU_WEBHOOK_SECRET` unset.

## GitHub Actions deployment (optional)

`.github/workflows/deploy.yml` deploys on every push to `main`. To enable:

1. Push this repo to GitHub.
2. In repo settings → Secrets and variables → Actions, add:
   - `CLOUDFLARE_API_TOKEN` — create at https://dash.cloudflare.com/profile/api-tokens with the "Edit Workers" template.
   - `CLOUDFLARE_ACCOUNT_ID` — find in the right sidebar of any Workers page in the dashboard.
3. Push to `main`.

Note: deploys via Actions only push the **code**. Secrets (`ACCOUNTS` etc.) stay where you set them with `wrangler secret put`. This is intentional — rotating a cookie should not require a git commit, and you should never have plaintext cookies in CI logs.

## Operating

- **View logs in real time:** `npx wrangler tail`
- **Manually trigger:** `curl "<worker-url>/trigger?key=<KEY>"`
- **Check today's KV state:** `curl "<worker-url>/status?key=<KEY>"`
- **Inspect / clear KV:** `npx wrangler kv key list --binding CHECKIN_KV` / `npx wrangler kv key delete <key> --binding CHECKIN_KV`

## Troubleshooting

### "Cookie likely expired — no logged-in marker found"

Most common cause: the cookie expired, or the marker string in `wrangler.toml` doesn't actually appear on the page anymore.

1. Re-log in to anyrouter.top in your browser.
2. Look at the page source (Ctrl+U) and confirm `LOGGED_IN_MARKER` is present in the HTML.
3. Refresh the cookie via `document.cookie` and update the `ACCOUNTS` secret.

The failed-attempt notification includes a 400-character excerpt of the response body so you can see what the server returned.

### Feishu webhook returns an error

- `19021` = signature error → recheck `FEISHU_WEBHOOK_SECRET` matches what's shown in the bot settings.
- `9499` = invalid request → URL likely wrong.
- HTTP 404 → URL wrong.

### Cron didn't fire

- Confirm the schedule in `wrangler.toml`: `crons = ["10 0 * * *", "40 0 * * *", "30 1 * * *"]` (UTC). Beijing time = UTC + 8.
- Check Cloudflare dashboard → Workers → your worker → Triggers → Cron Triggers tab. Recent invocations are listed there.
- Cron events can be delayed by a few minutes — that's normal.

## Security notes

- Cookies are session credentials. Never paste them into chats, screenshots, or commits.
- The `.dev.vars` file is gitignored — use `.dev.vars.example` as a template.
- The `MANUAL_TRIGGER_KEY` protects `/trigger` and `/status`. Pick something long (24+ random bytes) and treat it like any other secret.
- The Worker logs account names and HTTP status codes but **never** logs cookies.
- Worker secrets are encrypted at rest by Cloudflare and only decrypted at execution time.

## Layout

```
src/
  index.ts     # Worker entrypoint + scheduled() + HTTP routes
  checkin.ts   # Per-account fetch + retry + marker validation
  notify.ts    # Feishu signed-webhook client and card builder
  types.ts     # Shared types & env binding shape
wrangler.toml  # Worker config (cron, KV, vars)
.github/workflows/deploy.yml  # CI deploy on push to main
```
