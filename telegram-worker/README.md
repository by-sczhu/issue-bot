# Telegram 群机器人（Cloudflare Workers + grammy）

加到电报群里的机器人，功能：
- 群内 `@机器人 <问题>` 或 `/ask <问题>` → AI 答复
- `/translate <文本>` 或 `翻译:<文本>` → 中英互译（自动检测方向）
- `/chat_id` → 返回当前会话 chat_id
- `POST /send_message` → 接收 GitHub Actions 推送的 issue 通知

AI 用**任意 OpenAI 兼容 HTTP 端点**（如 OpenRouter / Google AI Studio / OpenAI）。
> 注意：GitHub Models 已于 2026-07-30 退役；Workers 环境也无法运行 Copilot CLI。
> GitHub Actions 侧用 Copilot CLI，Worker 侧则用可配置的 OpenAI 兼容端点（见下 `AI_API_KEY`）。

## 1. 创建机器人

1. Telegram 找 [@BotFather](https://t.me/BotFather)，发 `/newbot`，按提示取名，拿到 **token**。
2. 配置群内权限（BotFather → `/setprivacy`）：
   - 要在群里 `@机器人` 提问 → 选 `Disable`（关闭隐私模式，机器人能读到群内所有消息）；
   - 或把机器人加为群管理员，也能读取消息。
3. `/setjoingroups` 确保为 `Enabled`（允许加群）。
4. 把机器人拉进目标群，发 `/chat_id` 记下 **chat_id**（通知推送要用）。

## 2. 准备密钥（本地）

```bash
npm install           # 安装 grammy + wrangler
npx wrangler login    # 登录 Cloudflare

# 逐个注入密钥（输入不回显，不会写入仓库）
npx wrangler secret put BOT_TOKEN        # 第 1 步的机器人 token
npx wrangler secret put WEBHOOK_SECRET   # 自定义随机串，如 openssl rand -hex 16
npx wrangler secret put WORKER_SECRET    # 自定义随机串，供 GitHub Actions 调用校验
npx wrangler secret put AI_API_KEY       # AI 服务的 API key（见下）
npx wrangler secret put AI_API_BASE      # 可选，默认 https://openrouter.ai/api/v1/chat/completions
npx wrangler secret put AI_MODEL         # 可选，默认 nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free
npx wrangler secret put ALLOWED_CHAT_IDS # 可选：允许的 chat_id，多个用逗号分隔；留空则不限制
```

### AI_API_KEY 申请（任选其一）

- **OpenRouter**（推荐，有免费模型）：https://openrouter.ai → 注册 → Keys → 创建 key。
  默认端点 `https://openrouter.ai/api/v1/chat/completions`，默认模型 `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`（免费）。
- **Google AI Studio**：https://aistudio.google.com/apikey → 创建 key。
  端点设 `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`，模型 `gemini-2.0-flash`。
- **OpenAI**：https://platform.openai.com/api-keys → 创建 key。
  端点设 `https://api.openai.com/v1/chat/completions`，模型 `gpt-4o-mini`。

## 3. 部署

```bash
npx wrangler deploy
```

部署成功后得到 `https://issue-bot-telegram.<你的子域>.workers.dev`。

## 4. 注册 Webhook

```bash
# 把 <TOKEN> 换成机器人 token，<URL> 换成上面的 workers.dev 地址
curl -X POST "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "<URL>/telegram/webhook",
    "secret_token": "<你在 WEBHOOK_SECRET 填的随机串>",
    "allowed_updates": ["message"]
  }'

# 验证
curl "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"
```

`getWebhookInfo` 里 `url` 正确、`pending_update_count` 接近 0、`last_error_message` 为空即成功。

## 5. 测试

在群里发：
- `/chat_id` → 应返回数字 chat_id
- `/ask 什么是 BGP？` → 应返回中文答复
- `/translate Hello world` → 应返回中文译文
- `翻译 你好世界` → 应返回英文译文

## 6. 与 GitHub 机器人联动

在主仓库 `by-sczhu/issue-bot` 配置两个 repository variables/secrets：
- variable `TELEGRAM_WORKER_URL` = `https://issue-bot-telegram.<子域>.workers.dev`
- secret `TELEGRAM_WORKER_SECRET` = 上面 `WORKER_SECRET` 的值

配置后，新 issue / 重新打开 / 标签变更 / 关闭事件会自动推送到群里（推送到 `ALLOWED_CHAT_IDS` 的第一个，或 `/send_message` 里指定的 `chat_id`）。

## 安全说明

- 所有密钥只走 `wrangler secret`，不写入 `wrangler.toml` 或代码。
- `/send_message` 校验 `X-Worker-Secret`；Telegram webhook 校验 `X-Telegram-Bot-Api-Secret-Token`，都用常量时间比较。
- webhook 先回 200 再 `ctx.waitUntil` 后台处理，避免 Telegram 重试风暴。
- 国内 `workers.dev` 访问不稳定时，在 `wrangler.toml` 绑定自定义域名（取消 routes 注释）。
