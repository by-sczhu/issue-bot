# Issue Bot + Telegram 群机器人

> 📘 **完整部署与排障记录见 [`DEPLOYMENT.md`](DEPLOYMENT.md)**（含从零搭建步骤、密钥清单、本次踩过的 9 个坑）。

一套 GitHub 自动化机器人，部署到新仓库 `by-sczhu/issue-bot`：

| 功能 | 实现 | 触发 |
|---|---|---|
| 自动打标签 | 关键词硬规则 + AI 白名单分类 | 新 issue / 编辑 |
| 欢迎语 | 新 issue 首次评论 | `issues.opened` |
| AI 智能答复 | OpenRouter 免费模型生成初步答复 | 新 issue / `/ask` |
| stale 清理 | actions/stale 定时 | 每天 UTC 03:17 |
| 从 issue 建任务 | GraphQL 加入 Projects v2 | 新 issue / reopened / labeled |
| 中英互译 | 自动检测源语言 | 新 issue / 编辑 / `/translate` |
| Telegram 群推送 + 问答翻译 | Cloudflare Workers + grammy | issue 事件 / 群内 @ |

**AI 用 OpenRouter 免费模型**（OpenAI 兼容端点，默认 `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`）。
> 迁移说明：GitHub Models 于 2026-07-30 退役；Copilot CLI 方案因账号无 Copilot 订阅而认证失败，故最终改用 OpenRouter 免费方案。只需一个免费 API key（secret `AI_API_KEY`），无需 Copilot 订阅。

## 目录结构

```
.
├── .github/
│   ├── workflows/
│   │   ├── issue-bot.yml       # 欢迎/打标签/AI答复/翻译（1 次模型调用）
│   │   ├── stale.yml           # 定时清理
│   │   └── project-sync.yml    # 加入 Projects v2（PAT 隔离）
│   └── issue-bot.yml           # 集中配置：标签/关键词/提示词/开关
├── scripts/
│   ├── issue-prep.js           # 准备：欢迎/关键词标签/生成 AI prompt
│   ├── issue-apply.js          # 应用：AI 标签/答复/翻译（防御性解析）
│   └── notify-telegram.js      # 推送到 Telegram
├── telegram-worker/            # Telegram 群机器人（详见其 README）
└── README.md                   # 本文档
```

## 第 1 步：创建仓库并上传

1. 在 GitHub 新建仓库 `by-sczhu/issue-bot`（Public 或 Private 均可）。
2. 把本目录全部内容复制进去（含隐藏的 `.github/` 目录）。

## 第 2 步：配置仓库 Variables 和 Secrets

仓库 → Settings → Secrets and variables → Actions：

**Variables**（变量）：
| 名称 | 说明 | 示例 |
|---|---|---|
| `PROJECT_ID` | Projects v2 看板节点 ID | `PVT_xxx` |
| `AI_API_BASE` | AI 端点（可选，默认 OpenRouter） | `https://openrouter.ai/api/v1/chat/completions` |
| `AI_MODEL` | 模型 ID（可选，默认免费 DeepSeek） | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` |
| `TELEGRAM_WORKER_URL` | Telegram Worker 地址（可选） | `https://issue-bot-telegram.xxx.workers.dev` |

**Secrets**（密钥）：
| 名称 | 说明 |
|---|---|
| `AI_API_KEY` | **AI 必需**。OpenRouter 免费 API key |
| `PROJECT_TOKEN` | 建任务用。带 `Projects: Read and write` + `Issues: Read-only` 的 fine-grained PAT |
| `TELEGRAM_WORKER_SECRET` | 与 Worker 的 `WORKER_SECRET` 一致（可选） |

> 内置 `GITHUB_TOKEN` 由 Actions 自动提供，用于评论/打标签，无需手动配置。

### AI_API_KEY 申请（AI 必需）

1. 打开 https://openrouter.ai → 注册（可用 GitHub 账号登录）
2. 左侧 **Keys** → **Create Key** → 复制（形如 `sk-or-v1-...`）
3. 填入 secret：
   ```bash
   gh secret set AI_API_KEY -R by-sczhu/issue-bot
   ```
4. 默认模型 `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` 免费；额度/限速见 OpenRouter 控制台。想换模型设 variable `AI_MODEL`。

### PROJECT_TOKEN 申请

GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate：
- Resource owner：自己账号；Repository access：至少 `issue-bot`
- Permissions → **Repository permissions** → `Issues: Read-only`；**Account permissions** → `Projects: Read and write`
- 生成后填入 secret `PROJECT_TOKEN`。

### 获取 PROJECT_ID

```bash
gh auth refresh -s project,read:project   # 首次需要浏览器授权
gh project list --owner by-sczhu          # 找到目标看板编号 N
gh api graphql -f query='{
  organization(login: "by-sczhu") {
    projectV2(number: N) { id title }
  }
}' --jq '.data.organization.projectV2.id'
```
把输出的 `PVT_...` 填入 variable `PROJECT_ID`。

> 注意：默认 `GITHUB_TOKEN` 没有 `project` scope，所以建任务用单独的 `PROJECT_TOKEN`；它只用于 GraphQL 加项，不用于发评论（防循环）。

## 第 3 步：调整集中配置

编辑 `.github/issue-bot.yml`：
- `allowed_labels`：改成你仓库里实际存在的标签（需先创建这些标签）。
- `label_rules`：关键词规则按需增删。
- `enabled.*`：功能开关。
- `welcome_message` / `system_prompt`：自定义文案。

## 第 4 步：Telegram 群机器人

见 [`telegram-worker/README.md`](telegram-worker/README.md)，简要流程：
1. @BotFather 创建 bot，拿 token；关闭隐私模式或设管理员。
2. `npm install` → `wrangler secret put ...`（5 个密钥）→ `wrangler deploy`。
3. `setWebhook` 注册 `/telegram/webhook`。
4. 群里 `/chat_id` 验证。
5. 把 Worker URL 和 `WORKER_SECRET` 填回本仓库的 variables/secrets 完成联动。

## 第 5 步：验证

```bash
# 1. 静态校验（本地）
actionlint .github/workflows/*.yml
node --check scripts/issue-prep.js
node --check scripts/issue-apply.js
node --check scripts/notify-telegram.js
node --check telegram-worker/src/index.js

# 2. 端到端（在 GitHub 上）
gh issue create -R by-sczhu/issue-bot -t "测试：崩溃报错" -b "这是一个 bug，无法启动"
gh run watch -R by-sczhu/issue-bot --exit-status
gh issue view 1 -R by-sczhu/issue-bot --comments   # 核对欢迎语/标签/答复/译文
gh api graphql -f query='{ node(id: "PVT_...") { ... on ProjectV2 { items(first:5){nodes{id}} } } }'

# 3. 幂等性：重复运行，评论数不应增加
gh workflow run issue-bot.yml -R by-sczhu/issue-bot -f issue_number=1
```

## 防循环与幂等设计

- 所有 issue 写入（评论/标签）只用 `GITHUB_TOKEN`——GitHub 不会由它触发的写入再次启动 workflow。
- 每类评论带唯一 HTML 注释标记（`issue-bot:welcome/ai/translate`），发帖前检查已有评论。
- 打标签前比对现有标签；Projects 加项重复调用返回已有 item。
- `concurrency` 按 issue 号串行，`cancel-in-progress: false`。
- 忽略 Bot 作者（dependabot / github-actions / issue-bot）与 PR 评论。

## 说明

- workflow 中 action 均 pin 到完整 SHA；permissions 最小化（默认 `contents: read`）。
- 本环境无法替你创建 GitHub 仓库、申请 PAT/Bot token、部署 Worker——按上面步骤操作即可。
- 模型免费额度有速率限制，高流量时可能 429；脚本失败只 `core.warning` 不阻断。
