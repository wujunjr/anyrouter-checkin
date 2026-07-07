# AutoSignOn

Cloudflare Workers 定时给 Anyrouter / New-API 站点签到，并发送通知。

## 现在要做什么

1. 在 GitHub 仓库里添加两个 Actions Secrets：

   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`

2. 更新 Cloudflare Worker 的 `ACCOUNTS` secret：

   - `muyuan` 不用改，它现在的 `accessToken` 工作正常。
   - 两个 Anyrouter 账号建议补上 `username` / `password`，以后 session 或 token 失效时 Worker 会自动登录并缓存新的系统访问令牌。
   - 已经过期的账号也可以直接填一个新的 `accessToken`。

3. 通知只使用 Server酱 (`NOTIFY_WEBHOOK_URL`)，详见下文「通知配置」。

4. 之后只要 push 到 GitHub 的 `main` 分支，就会自动 typecheck 并部署到 Cloudflare Workers。

## ACCOUNTS 格式

`accounts.json` 已经被 `.gitignore` 忽略，可以放本地真实配置。示例：

```json
[
  {
    "name": "wujunjr",
    "userId": "171765",
    "cookie": "session=...",
    "username": "your-anyrouter-login",
    "password": "your-anyrouter-password"
  },
  {
    "name": "linuxdo",
    "userId": "172222",
    "cookie": "session=...",
    "username": "your-anyrouter-login",
    "password": "your-anyrouter-password"
  },
  {
    "name": "muyuan",
    "baseUrl": "https://muyuan.do/",
    "signInPath": "/api/user/checkin",
    "selfPath": "/api/user/self",
    "cookie": "session=...",
    "accessToken": "...",
    "userId": "17513"
  }
]
```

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

## 自动恢复机制

Worker 会按这个顺序认证：

1. 优先使用 KV 缓存的 `access-token:<account>`
2. 其次使用 `ACCOUNTS` 里的 `accessToken`
3. 再使用 session cookie
4. 如果账号配置了 `username` / `password`，认证失败时自动调用 `/api/user/login`，然后生成并缓存新的 `/api/user/token`

所以 Anyrouter 账号补好登录信息后，就不需要每 30 天手动换 session。

## 当前注意点

- `linuxdo` 当前 session 已过期，需要补 `username/password` 或一个新的 `accessToken` 才能恢复。
- `wujunjr` 还能签到，补 `username/password` 后会更稳。
- `muyuan` 不要动，保持现有 `accessToken`。
