/**
 * Telegram 群机器人（Cloudflare Workers + grammy）
 *
 * 功能：
 *  - 群内 @机器人 / /ask <问题>  → AI 生成答复
 *  - /translate <文本> 或 @机器人发文本 → 中英互译（自动检测）
 *  - /chat_id → 返回当前会话 chat_id（便于配置通知目标）
 *  - POST /send_message → 供 GitHub Actions 推送 issue 事件（X-Worker-Secret 校验）
 *
 * 注意：GitHub Models 已于 2026-07-30 退役；Workers 环境也无法运行 Copilot CLI。
 * 因此 Worker 的 AI 用任意 OpenAI 兼容 HTTP 端点（密钥 AI_API_KEY 自行申请，
 * 如 OpenRouter / Google AI Studio / OpenAI）。GitHub Actions 侧仍用 Copilot CLI。
 *
 * 密钥（wrangler secret put）：
 *  - BOT_TOKEN        机器人 token
 *  - WEBHOOK_SECRET   Telegram → Worker 的 secret_token
 *  - WORKER_SECRET    GitHub → Worker /send_message 的校验密钥
 *  - AI_API_KEY       AI 服务 API key
 *  - AI_API_BASE      AI 端点（可选，默认 https://openrouter.ai/api/v1/chat/completions）
 *  - AI_MODEL         模型 ID（可选，默认 nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free）
 *  - ALLOWED_CHAT_IDS 可选，允许的 chat_id 白名单（逗号分隔）
 */

import { Bot, webhookCallback } from 'grammy';
const CJK = /[\u3400-\u9FFF\uF900-\uFAFF]/;
const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// 常量时间比较，防时序侧信道
function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a || ''));
  const y = enc.encode(String(b || ''));
  if (x.byteLength !== y.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < x.byteLength; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// 调 OpenAI 兼容的 AI 端点（如 OpenRouter / Google AI Studio / OpenAI）
async function askModel(env, system, user) {
  const base = env.AI_API_BASE || 'https://openrouter.ai/api/v1/chat/completions';
  const model = env.AI_MODEL || 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free';
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.AI_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model,
      temperature: 0.3,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user.slice(0, 12000) }
      ]
    }),
    signal: AbortSignal.timeout(25000)
  });
  if (!res.ok) throw new Error(`模型 HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return (data.choices?.[0]?.message?.content || '').trim();
}

function allowed(env, chatId) {
  const list = (env.ALLOWED_CHAT_IDS || '').split(',').map((x) => x.trim()).filter(Boolean);
  return list.length === 0 || list.includes(String(chatId));
}

// 创建机器人（每个请求新建，Worker 无状态）
function makeBot(env) {
  const bot = new Bot(env.BOT_TOKEN);

  bot.command('start', (ctx) => ctx.reply('你好！在群里 @我 提问，或用 /ask <问题>、/translate <文本>。'));

  bot.command('chat_id', (ctx) => ctx.reply(`当前 chat_id：<code>${ctx.chat.id}</code>`, { parse_mode: 'HTML' }));

  bot.command('ask', async (ctx) => {
    if (!allowed(env, ctx.chat.id)) return;
    const q = ctx.match.toString().trim();
    if (!q) return ctx.reply('用法：/ask <你的问题>');
    await ctx.replyWithChatAction('typing');
    try {
      const ans = await askModel(env, '你是 Telegram 群里的 AI 助手，请用中文简洁、有帮助地回答。', q);
      await ctx.reply(ans.slice(0, 3500) || '（无答复）');
    } catch (e) {
      await ctx.reply(`AI 调用失败：${e.message}`);
    }
  });

  bot.command('translate', async (ctx) => {
    if (!allowed(env, ctx.chat.id)) return;
    const text = ctx.match.toString().trim();
    if (!text) return ctx.reply('用法：/translate <文本>');
    await ctx.replyWithChatAction('typing');
    try {
      const dir = CJK.test(text) ? '把中文翻译成英文' : '把英文翻译成中文';
      const res = await askModel(env, `你是翻译助手，${dir}，只输出译文，不要解释。`, text);
      await ctx.reply(res.slice(0, 3500) || '（无译文）');
    } catch (e) {
      await ctx.reply(`翻译失败：${e.message}`);
    }
  });

  // 群内 @机器人 的文本（非指令）→ 当作 /ask；含中文且像翻译请求的走翻译
  bot.on('message:text', async (ctx) => {
    if (!allowed(env, ctx.chat.id)) return;
    const text = ctx.message.text.trim();
    if (!text || text.startsWith('/')) return;
    await ctx.replyWithChatAction('typing');
    try {
      const isTranslate = /^翻译[:：]?/.test(text);
      const q = isTranslate ? text.replace(/^翻译[:：]?/, '').trim() : text;
      if (!q) return;
      const ans = isTranslate
        ? await askModel(env, '你是翻译助手，把用户输入在中英之间互译（自动检测方向），只输出译文。', q)
        : await askModel(env, '你是 Telegram 群里的 AI 助手，请用中文简洁、有帮助地回答。', q);
      await ctx.reply(ans.slice(0, 3500) || '（无答复）');
    } catch (e) {
      await ctx.reply(`处理失败：${e.message}`);
    }
  });

  bot.catch((err) => console.error('[bot error]', err));
  return bot;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // GitHub → Worker：推送 issue 通知
    if (request.method === 'POST' && url.pathname === '/send_message') {
      if (!timingSafeEqual(request.headers.get('X-Worker-Secret'), env.WORKER_SECRET)) {
        return new Response('Forbidden', { status: 403 });
      }
      try {
        const body = await request.json();
        const chatId = body.chat_id || (env.ALLOWED_CHAT_IDS || '').split(',')[0];
        if (!chatId) return new Response('no chat_id', { status: 400 });
        const tg = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: body.text || '(空消息)',
            parse_mode: body.parse_mode || 'HTML'
          }),
          signal: AbortSignal.timeout(15000)
        });
        if (!tg.ok) console.error('[TG sendMessage]', tg.status, await tg.text());
      } catch (e) {
        console.error('[send_message]', e.message);
      }
      return new Response('OK', { status: 200 });
    }

    // Telegram → Worker：webhook
    if (request.method === 'POST' && url.pathname === '/telegram/webhook') {
      // 校验 Telegram 的 secret_token（常量时间比较）
      if (env.WEBHOOK_SECRET &&
          !timingSafeEqual(request.headers.get('X-Telegram-Bot-Api-Secret-Token'), env.WEBHOOK_SECRET)) {
        return new Response('Forbidden', { status: 403 });
      }
      const bot = makeBot(env);
      // cloudflare-mod 适配器会 await 处理并生成响应，必须直接 return，
      // 否则 grammy 的 reply 调用未完成 Worker 就被终止（命令无回复）
      const cb = webhookCallback(bot, 'cloudflare-mod');
      try {
        return await cb(request);
      } catch (e) {
        console.error('[webhook]', e);
        return new Response('OK', { status: 200 });
      }
    }

    // 健康检查
    if (request.method === 'GET' && url.pathname === '/') {
      return new Response('Issue Bot Telegram Worker is running.', { status: 200 });
    }

    return new Response('Not found', { status: 404 });
  }
};
