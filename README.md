# AutoSignOn

Cloudflare Workers 定时给 Anyrouter / New-API 站点签到，并发送通知。

## 现在要做什么

1. 在 GitHub 仓库里添加两个 Actions Secrets：

   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`

2. 更新 Cloudflare Worker 的 `ACCOUNTS` secret。**anyrouter.top 从 2026-12 起不再用 session cookie 签到**（`/api/user/sign_in` 已 404，签到改为 `POST /api/user/checkin`，全部接口要 `Authorization: Bearer <token>`）。现在每个账号按下面任意一种方式配置即可：

   - `username` / `password`（能用密码登录的账号）：Worker 每次运行都会重新登录换取新令牌，**永久有效，不需要定期手工续期**。
   - `accessToken`（第三方登录、没有密码的账号）：个人设置里的「系统访问令牌」，长期有效，直接当 Bearer 用。
   - `refreshToken`：仅作兜底。这类令牌会在任何人下次登录时被服务端作废，不适合长期依赖。

3. 通知只使用 Server酱 (`NOTIFY_WEBHOOK_URL`)，详见下文「通知配置」。

4. 之后只要 push 到 GitHub 的 `main` 分支，就会自动 typecheck 并部署到 Cloudflare Workers。

## ACCOUNTS 格式

`accounts.json` 已经被 `.gitignore` 忽略，可以放本地真实配置。示例：

```json
[
  {
    "name": "wujunjr",
    "userId": "171765",
    "username": "your-login-email",
    "password": "your-password"
  },
  {
    "name": "linuxdo",
    "userId": "172222",
    "accessToken": "系统访问令牌（32 位，站点「个人设置」里生成）"
  }
]
```

`cookie` 是旧版 session 流程的字段，anyrouter.top 已经不用了；只有给别的老站点跑时才需要（并且要把 `signInPath` 指回那个站点的签到路由，Worker 才会走旧流程）。

更新线上 secret：

```powershell
Get-Content accounts.json -Raw | npx wrangler secret put ACCOUNTS
```

## 通知配置

只配置一个通知通道：

- `NOTIFY_WEBHOOK_URL`：Server酱 (sct.ftqq.com) 推送地址，手机 App 收通知。格式 `https://sctapi.ftqq.com/<SendKey>.send`，免费版 5 条/天。

不配置则不发任何通知。

### Server酱

1. 打开 https://sct.ftqq.com/sendkey ，用微信 / GitHub 登录，获取 SendKey。
2. 写入 Cloudflare Worker secret：

```powershell
"https://sctapi.ftqq.com/<你的SendKey>.send" | npx wrangler secret put NOTIFY_WEBHOOK_URL
```

3. 手机安装 Server酱 App，登录同一账号即可接收推送。

vivo/iQOO 需要确认这些系统设置，否则推送可能被后台限制：

- Server酱 App 通知权限：允许通知、锁屏通知、横幅或悬浮通知。
- 电池设置：允许后台高耗电，不要设成智能省电。
- 应用管理：允许自启动、关联启动、后台运行。
- 如果仍然延迟，把 Server酱 加到最近任务锁定。

### 手动触发 / 查看状态

- 查看今天每个账号状态：`https://<worker-url>/status?key=<MANUAL_TRIGGER_KEY>`
- 立刻手动重试一次：`https://<worker-url>/trigger?key=<MANUAL_TRIGGER_KEY>`

`MANUAL_TRIGGER_KEY` 通过 `wrangler secret put MANUAL_TRIGGER_KEY` 设置。

## GitHub 自动部署

workflow 在 `.github/workflows/deploy.yml`：

- push 到 `main` 自动部署
- 也可以在 GitHub Actions 页面手动点 `Run workflow`
- 部署前会跑 `npm ci` 和 `npm run typecheck`
- Cloudflare Worker secrets 不经过 GitHub，仍然留在 Cloudflare 里

GitHub Secrets 设置位置：

`GitHub repo -> Settings -> Secrets and variables -> Actions -> New repository secret`

`CLOUDFLARE_ACCOUNT_ID` 可以在 Cloudflare Workers 页面右侧找到。

`CLOUDFLARE_API_TOKEN` 建议用 Cloudflare 的 `Edit Cloudflare Workers` 模板创建。

## 常用命令

本地类型检查：

```powershell
npm run typecheck
```

手动部署：

```powershell
npx wrangler deploy
```

查看线上 secrets 名称：

```powershell
npx wrangler secret list
```

查看今天签到状态：

```powershell
curl "https://anyrouter-checkin.wujunjr.workers.dev/status?key=<MANUAL_TRIGGER_KEY>"
```

手动触发签到：

```powershell
curl "https://anyrouter-checkin.wujunjr.workers.dev/trigger?key=<MANUAL_TRIGGER_KEY>"
```

## 认证顺序

每个账号按这个顺序拿令牌，拿到就用：

1. `accessToken`（系统访问令牌）—— 不需要额外请求，最省事。
2. `username` / `password` —— 每次运行调用 `POST /api/user/login` 换一个 15 分钟有效的 JWT。**每次都是新的，所以永远不会「过期」**，也不需要手工续期。
3. `refreshToken` —— 用 `new_api_refresh` cookie 换 JWT。任何人下次登录都会让服务端作废这类令牌（返回 401 并主动清空 cookie），所以只当兜底。

拿到令牌后统一走 `POST /api/user/checkin`（Bearer）→ `GET /api/user/self` 取余额。日报里的 `cred:` 会显示本次用的是哪条腿，便于判断哪里出了问题。

旧的 session cookie 流程仍然保留：只有当账号显式把 `signInPath` 指到别的路由（不是 `/api/user/checkin`）时才会走它，给其它老版 New-API 站点用。

## 当前账号状态

- `wujunjr`：靠 `username` / `password` 每次登录换 JWT，全自动。
- `linuxdo`：第三方登录、没有密码，靠 `accessToken`（系统访问令牌），长期有效。
- 这两个账号都不再需要定期手工更新任何凭据。
