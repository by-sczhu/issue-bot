# Issue Bot 完整部署文档

> 记录从零搭建到全部跑通的完整过程，供以后重建或迁移参考。
> 对应仓库：`by-sczhu/issue-bot`　Telegram Bot：`@zhucnbot`
> 最后更新：2026-12-22

## 一、架构总览

```
GitHub issue 事件
  ├─ Issue Bot workflow ──→ GitHub Issues（欢迎/标签/答复/翻译）
  │                     ├─→ OpenRouter 免费模型（AI 推理）
  │                     └─→ Telegram Worker /send_message ──→ 群推送
  └─ Project sync workflow ──→ GitHub Projects v2

Telegram 群消息（@机器人 / /ask / /translate）
  └─→ Telegram Webhook ──→ Cloudflare Worker（grammy）──→ OpenRouter ──→ 群回复
```

| 组件 | 平台 | 地址/标识 |
|---|---|---|
| 代码仓库 | GitHub | `https://github.com/by-sczhu/issue-bot` |
| AI 后端 | OpenRouter | `deepseek/nemotron-3-nano...:free`（见下） |
| issue 分类 | GitHub Actions | 3 个 workflow |
| Telegram Bot | @BotFather | `@zhucnbot` |
| Telegram Worker | Cloudflare Workers | `https://issue-bot-telegram.52029828.workers.dev` |
| 任务看板 | GitHub Projects v2 | `PVT_kwHOA8o3jM4A4pgu`（#1） |

## 二、前置条件

1. GitHub 账号 `by-sczhu`，gh CLI 已登录（`gh auth status`）
2. Cloudflare 账号（Workers 免费额度）
3. Telegram 账号（创建 bot + 建群）
4. OpenRouter 账号（免费 API key）
5. 本地 Node.js + npm（部署 Worker 用）

## 三、部署步骤（按顺序）

### 步骤 1：创建仓库并推送代码

```bash
# 1. 创建仓库（Public）
gh repo create by-sczhu/issue-bot --public --description "Issue Bot + Telegram 群机器人"

# 2. 在本地项目目录初始化（工作区目录本身非 git 仓库）
cd <项目目录>
git init -b main
git config user.name "by-sczhu"
git config user.email "sczhu@users.noreply.github.com"
git add -A
git commit -m "feat: issue bot"
git remote add origin https://github.com/by-sczhu/issue-bot.git
git push -u origin main
```

**关键**：务必先建 `.gitignore` 排除 `node_modules/`！否则 `workerd.exe`（106MB）会导致推送被拒（见故障排查 5）。

### 步骤 2：创建标签

仓库默认自带 `bug`/`enhancement`/`documentation`/`question`/`help wanted`/`wontfix`/`duplicate`，正好与 `.github/issue-bot.yml` 的 `allowed_labels` 一致。若缺失：

```bash
for spec in "bug:d73a4a" "enhancement:a2eeef" "documentation:0075ca" "question:d876e3"; do
  name="${spec%%:*}"; color="${spec#*:}"
  gh label create "$name" --repo by-sczhu/issue-bot --color "$color" --force
done
```

### 步骤 3：配置 AI（OpenRouter）

> GitHub Models 已退役、Copilot CLI 需订阅——最终用 OpenRouter 免费模型。

1. https://openrouter.ai 注册 → Keys → Create Key
2. 配置 secret：
   ```bash
   gh secret set AI_API_KEY -R by-sczhu/issue-bot
   ```
3. 默认模型在 `scripts/issue-prep.js` 和 `telegram-worker/src/index.js`：
   `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`
   换模型设 variable `AI_MODEL`。**免费模型会变动/限流**，部署前先 curl 测一下可用性。

### 步骤 4：配置 Projects v2 建任务

```bash
# 1. 授权本地 gh 的 project scope（浏览器交互）
gh auth refresh -h github.com -s project,read:project

# 2. 查看板 ID
gh api graphql -f query='{user(login:"by-sczhu"){projectsV2(first:10){nodes{id title number}}}}' \
  --jq '.data.user.projectsV2.nodes[]'

# 3. 配置 variable 和 secret
printf '%s' 'PVT_xxx' | gh variable set PROJECT_ID -R by-sczhu/issue-bot
gh secret set PROJECT_TOKEN -R by-sczhu/issue-bot   # 用专用 fine-grained PAT
```

`PROJECT_TOKEN` 申请：fine-grained PAT → Repository access 至少 issue-bot →
`Issues: Read-only` + `Projects: Read and write`。

> 当前部署为图省事用了本地 gh 主 token（权限偏大），建议换成专用 PAT。

### 步骤 5：部署 Telegram Worker

```bash
cd telegram-worker
npm install
npx wrangler login            # 浏览器授权 Cloudflare

# 注入 6 个密钥（stdin 方式，不写死）
printf '%s' '<BOT_TOKEN>'        | npx wrangler secret put BOT_TOKEN
printf '%s' '<随机串>'           | npx wrangler secret put WEBHOOK_SECRET
printf '%s' '<随机串>'           | npx wrangler secret put WORKER_SECRET
printf '%s' '<OpenRouter key>'   | npx wrangler secret put AI_API_KEY
printf '%s' '<模型ID>'           | npx wrangler secret put AI_MODEL
printf '%s' '<群chat_id>'        | npx wrangler secret put ALLOWED_CHAT_IDS

npx wrangler deploy
```

### 步骤 6：绑定 Telegram Webhook

```bash
TOKEN='<BOT_TOKEN>'
URL='https://issue-bot-telegram.<子域>.workers.dev/telegram/webhook'
curl -X POST "https://api.telegram.org/bot${TOKEN}/setWebhook" \
  -H "Content-Type: application/json" \
  -d "{\"url\":\"${URL}\",\"secret_token\":\"<WEBHOOK_SECRET>\",\"allowed_updates\":[\"message\"]}"

curl "https://api.telegram.org/bot${TOKEN}/getWebhookInfo"   # pending=0 且无 last_error
```

**Telegram bot 配置**（@BotFather）：
- `/setprivacy` → Disable（或设管理员），让机器人能读到群消息
- `/setjoingroups` → Enabled
- 把 bot 拉进群，发 `/chat_id` 拿 chat_id

### 步骤 7：打通 GitHub → Telegram 联动

```bash
printf '%s' 'https://issue-bot-telegram.<子域>.workers.dev' | gh variable set TELEGRAM_WORKER_URL -R by-sczhu/issue-bot
printf '%s' '<WORKER_SECRET>' | gh secret set TELEGRAM_WORKER_SECRET -R by-sczhu/issue-bot
```

## 四、密钥与变量清单

**仓库 Secrets**（`gh secret list -R by-sczhu/issue-bot`）：
| 名称 | 用途 | 来源 |
|---|---|---|
| `AI_API_KEY` | AI 推理 | OpenRouter 免费 key |
| `PROJECT_TOKEN` | 加入 Projects v2 | 专用 PAT（project scope） |
| `TELEGRAM_WORKER_SECRET` | GitHub→Worker 校验 | 自定义随机串 |

**仓库 Variables**：
| 名称 | 用途 |
|---|---|
| `PROJECT_ID` | 看板节点 ID（PVT_...） |
| `TELEGRAM_WORKER_URL` | Worker 地址 |
| `AI_MODEL`（可选） | 覆盖默认模型 |

**Worker Secrets**（`wrangler secret list`）：
`BOT_TOKEN` / `WEBHOOK_SECRET` / `WORKER_SECRET` / `AI_API_KEY` / `AI_MODEL` / `ALLOWED_CHAT_IDS`

> 所有密钥只走 secret，绝不写入代码或 wrangler.toml。

## 五、验证（端到端）

```bash
# 静态校验
actionlint .github/workflows/*.yml
node --check scripts/issue-prep.js
node --check scripts/issue-apply.js

# 触发 issue 机器人（关键词标签 + AI 答复 + 翻译 + 推送）
gh issue create -R by-sczhu/issue-bot -t "测试：程序 crash" -b "报错无法启动"
gh run watch -R by-sczhu/issue-bot --exit-status
gh issue view 1 -R by-sczhu/issue-bot --comments   # 应有 welcome/ai/translate 标记

# 翻译指令
gh issue comment 1 -R by-sczhu/issue-bot --body "/translate 你好世界"
# 注意：Git Bash 会重写 /translate 路径，加 MSYS_NO_PATHCONV=1

# 验证 Projects v2
gh api graphql -f query='{node(id:"PVT_..."){... on ProjectV2{items(first:10){nodes{id}}}}}'

# 验证 Telegram 群
# 群里发 /chat_id、/ask 用一句话解释 DNS，应收到回复
# 新 issue 应推送到群且中文正常
```

## 六、故障排查（本次踩过的坑）

1. **GitHub Models 退役**：2026-07-30 完全退役，端点只返回 "OK"（Content-Type text/plain）。→ 改用 OpenRouter。
2. **Copilot CLI 认证失败**：账号无 Copilot 订阅时 `copilot` 报 `Authentication failed`，`user/copilot/billing` 返回 404。→ 改用 OpenRouter。
3. **免费模型变动**：OpenRouter 免费模型会下线/限流（如 deepseek:free 已不可用）。部署前用 curl 测：`curl -X POST .../chat/completions -d '{"model":"..."}'`。
4. **AI 输出非 JSON**：必须加 `response_format: {type:'json_object'}`；`issue-apply.js` 的 `extractJson()` 做防御性解析（去 ``` 围栏、截取首尾大括号）。
5. **推送被拒 GH001**：误提交 `node_modules` 含 106MB 的 `workerd.exe`，即使后续删除，历史里仍在 → pre-receive hook 拒绝。解决：加 `.gitignore` + `git rm -r --cached` + 用 `git checkout --orphan` 重建干净历史 + `git push -f`（仅适用于无他人协作的新仓库）。
6. **webhook 命令无回复**：`webhookCallback(bot,'cloudflare-mod')` 必须用 `return await cb(request)`，不能用 `ctx.waitUntil` + 直接返回 200，否则 grammy 处理未完成 worker 即终止。
7. **Telegram 中文乱码**：workflow 的 notify 步骤必须显式传 `env: TELEGRAM_WORKER_URL/TELEGRAM_WORKER_SECRET`，否则脚本读空值静默跳过；修复后中文正常。
8. **Git Bash 路径重写**：`/translate` 被重写成 `C:/Program Files/Git/translate`，用 `MSYS_NO_PATHCONV=1` 前缀。
9. **gh auth refresh 设备码**：需浏览器访问 github.com/login/device 输入码，自动化工具受控不可用，需用户手动完成。

## 七、当前部署状态（2026-12-22）

- ✅ 仓库 `by-sczhu/issue-bot`：15 文件，4 workflow active
- ✅ AI：OpenRouter 免费模型，AI 答复/翻译已验证
- ✅ Telegram：`@zhucnbot` + Worker 已部署，webhook 绑定，群推送中文正常
- ✅ Projects v2：issue #1 已加入看板
- ⚠️ `PROJECT_TOKEN` 建议换成专用 fine-grained PAT（当前用主 token）
