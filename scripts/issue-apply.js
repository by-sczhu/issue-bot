/**
 * 应用阶段：防御性解析 Copilot 输出，应用 AI 标签 / 答复 / 翻译（幂等）
 * 在 actions/github-script 中运行，注入 { github, context, core }。
 * 依赖 env：AI_RESPONSE（OpenRouter 输出）、PREP_JSON（准备阶段上下文）
 */

const MARK = {
  ai: '<!-- issue-bot:ai -->',
  translate: '<!-- issue-bot:translate -->'
};
const CJK = /[\u3400-\u9FFF\uF900-\uFAFF]/;

// 防御性提取 JSON：去掉 ```json 代码块围栏与前后缀，截取第一个 { 到最后一个 }
function extractJson(text) {
  if (!text) return null;
  let s = String(text).trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(s.slice(start, end + 1)); }
  catch (e) { return null; }
}

module.exports = async function issueApply({ github, context, core }) {
  const prep = JSON.parse(process.env.PREP_JSON || '{}');
  const out = extractJson(process.env.AI_RESPONSE);
  if (!out) {
    core.warning('AI 输出无法解析为 JSON，跳过 AI 结果应用');
    return;
  }

  const { ctx, action, mode, bodyHash, allowed, existingLabels, keywordLabels, enabled, translationCfg, aiReplyCfg } = prep;
  const title = (context.payload.issue && context.payload.issue.title) || '';
  const body = (context.payload.issue && context.payload.issue.body) || '';
  const rawText = `${title}\n${body}`;

  // AI 标签（白名单过滤 + 去重 + 上限 2）
  if (enabled.labeling && mode !== 'translate') {
    const aiLabels = (Array.isArray(out.labels) ? out.labels : [])
      .filter((l) => allowed.includes(l))
      .filter((l) => !existingLabels.includes(l) && !keywordLabels.includes(l))
      .slice(0, 2);
    if (aiLabels.length) {
      await github.rest.issues.addLabels({ ...ctx, labels: aiLabels });
      core.info(`AI 标签：${aiLabels.join(', ')}`);
    }
  }

  // AI 答复（幂等）
  if (enabled.ai_reply && out.reply && !prep.hasAi && mode !== 'translate') {
    await github.rest.issues.createComment({
      ...ctx,
      body: `${MARK.ai}\n> 🤖 AI 初步答复（仅供参考）\n\n${String(out.reply).slice(0, 3000)}`
    });
    core.info('已发送 AI 答复');
  }

  // 中英互译（自动检测源语言 / 指令触发）
  const shouldTranslate = enabled.translation && (
    mode === 'translate' ||
    (action === 'opened' && translationCfg.auto_on_open !== false) ||
    (action === 'edited' && translationCfg.auto_on_edit !== false)
  );
  if (shouldTranslate && out.translation && rawText.trim()) {
    const srcLang = CJK.test(rawText) ? 'zh' : 'en';
    const tgtLang = srcLang === 'zh' ? 'EN' : '中文';
    await github.rest.issues.createComment({
      ...ctx,
      body: `${MARK.translate} hash:${bodyHash}\n> 🌐 自动翻译（${srcLang.toUpperCase()} → ${tgtLang}）\n\n${String(out.translation).slice(0, 3000)}`
    });
    core.info('已发送翻译');
  }

  core.info('AI 结果应用完成');
};
