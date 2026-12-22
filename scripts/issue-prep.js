/**
 * 准备阶段：欢迎语 / 关键词打标签 / 生成 prompt / 调 OpenRouter AI
 * 在 actions/github-script 中运行，注入 { github, context, core }。
 * 输出：
 *  - need_ai: 'true'/'false'
 *  - ai_response: AI 原始输出（供 apply 阶段解析）
 *  - prep_json: 上下文（供 apply 阶段使用）
 */

const MARK = {
  welcome: '<!-- issue-bot:welcome -->',
  ai: '<!-- issue-bot:ai -->',
  translate: '<!-- issue-bot:translate -->'
};
const CJK = /[\u3400-\u9FFF\uF900-\uFAFF]/;

module.exports = async function issuePrep({ github, context, core }) {
  const cfg = JSON.parse(process.env.BOT_CONFIG || '{}');
  const enabled = cfg.enabled || {};
  const repo = { owner: context.repo.owner, repo: context.repo.repo };

  const isDispatch = context.eventName === 'workflow_dispatch';
  const isIssue = context.eventName === 'issues';
  const isComment = context.eventName === 'issue_comment';

  let issueNumber, issue, action;
  if (isDispatch) {
    issueNumber = Number(context.payload.inputs.issue_number);
    const { data } = await github.rest.issues.get({ ...repo, issue_number: issueNumber });
    issue = data;
    action = 'opened';
  } else if (isIssue) {
    issueNumber = context.payload.issue.number;
    issue = context.payload.issue;
    action = context.payload.action;
  } else if (isComment) {
    issueNumber = context.payload.issue.number;
    issue = context.payload.issue;
    action = 'comment';
  } else {
    core.setOutput('need_ai', 'false');
    return;
  }

  const login = (context.payload.sender && context.payload.sender.login) || '';
  const ignore = cfg.ignore_authors || [];
  if (isIssue && ignore.includes(login)) {
    core.info(`忽略来自 ${login} 的 issue`);
    core.setOutput('need_ai', 'false');
    return;
  }

  let commentMode = '';
  let commentText = '';
  if (isComment) {
    const c = context.payload.comment;
    if (ignore.includes(c.user && c.user.login)) {
      core.setOutput('need_ai', 'false');
      return;
    }
    commentText = c.body || '';
    if (commentText.startsWith((cfg.ai_reply && cfg.ai_reply.command) || '/ask')) commentMode = 'ask';
    else if (commentText.startsWith((cfg.translation && cfg.translation.command) || '/translate')) commentMode = 'translate';
    else { core.setOutput('need_ai', 'false'); return; }
  }

  const ctx = { ...repo, issue_number: issueNumber };
  const title = issue.title || '';
  const body = issue.body || '';
  const rawText = `${title}\n${body}`;

  const comments = await github.paginate(github.rest.issues.listComments, { ...ctx, per_page: 100 });
  const has = (tag) => comments.some((c) => c.body && c.body.includes(MARK[tag]));

  // 欢迎语
  if (enabled.welcome && action === 'opened' && !has('welcome')) {
    await github.rest.issues.createComment({ ...ctx, body: `${MARK.welcome}\n${(cfg.welcome_message || '感谢提 issue！').trim()}` });
    core.info('已发送欢迎语');
  }

  // 关键词打标签
  const repoLabels = (await github.paginate(github.rest.issues.listLabelsForRepo, { ...repo, per_page: 100 })).map((l) => l.name);
  const allowed = (cfg.allowed_labels || []).filter((l) => repoLabels.includes(l));
  const lowerRaw = rawText.toLowerCase();
  const keywordLabels = [];
  for (const [label, kws] of Object.entries(cfg.label_rules || {})) {
    if (!allowed.includes(label)) continue;
    if ((kws || []).some((kw) => lowerRaw.includes(String(kw).toLowerCase()))) keywordLabels.push(label);
  }
  const existingLabels = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
  const toAdd = [...new Set(keywordLabels.filter((l) => !existingLabels.includes(l)))];
  if (enabled.labeling && toAdd.length) {
    await github.rest.issues.addLabels({ ...ctx, labels: toAdd });
    core.info(`关键词命中标签：${toAdd.join(', ')}`);
  }

  // 是否需要 AI
  const needAI = commentMode === 'ask' || commentMode === 'translate' || isDispatch ||
    (isIssue && (action === 'opened' || action === 'edited' || action === 'reopened'));
  if (!needAI) {
    core.setOutput('need_ai', 'false');
    return;
  }

  // 编辑事件：正文 hash 未变则跳过
  const crypto = require('crypto');
  const bodyHash = crypto.createHash('md5').update(rawText).digest('hex').slice(0, 12);
  if (action === 'edited' && has('translate')) {
    const last = comments.filter((c) => c.body && c.body.includes(MARK.translate)).pop();
    if (last && last.body.includes(`hash:${bodyHash}`)) {
      core.info('正文未变化，跳过重复翻译');
      core.setOutput('need_ai', 'false');
      return;
    }
  }

  const prep = {
    ctx, issueNumber, action, mode: commentMode || 'open', bodyHash,
    allowed, existingLabels, keywordLabels: toAdd,
    hasAi: has('ai'), hasTranslate: has('translate'),
    enabled: { ai_reply: !!enabled.ai_reply, translation: !!enabled.translation, labeling: !!enabled.labeling },
    translationCfg: cfg.translation || {}, aiReplyCfg: cfg.ai_reply || {}
  };
  core.setOutput('prep_json', JSON.stringify(prep));

  // 调 OpenRouter（OpenAI 兼容）
  const apiKey = process.env.AI_API_KEY;
  if (!apiKey) {
    core.warning('未配置 AI_API_KEY secret，跳过 AI 推理');
    core.setOutput('need_ai', 'false');
    return;
  }
  const base = process.env.AI_API_BASE || 'https://openrouter.ai/api/v1/chat/completions';
  const model = process.env.AI_MODEL || 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free';
  const systemPrompt = cfg.system_prompt || '你是 issue 助手，只输出 JSON：{"labels":[],"reply":"","translation":""}';
  const userText = commentMode === 'ask' ? commentText : rawText;
  const userContent = `模式：${commentMode || 'open'}\n允许标签：${allowed.join(',')}\n标题：${title}\n正文：${userText.slice(0, 8000)}`;

  try {
    const res = await fetch(base, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': `https://github.com/${repo.owner}/${repo.repo}`,
        'X-Title': 'issue-bot'
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent }
        ]
      }),
      signal: AbortSignal.timeout(60000)
    });
    if (!res.ok) {
      core.warning(`AI 调用失败：HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      core.setOutput('need_ai', 'false');
      return;
    }
    const data = await res.json();
    const content = data.choices?.[0]?.message?.content || '';
    core.setOutput('ai_response', content);
    core.setOutput('need_ai', 'true');
    core.info('AI 推理完成');
  } catch (e) {
    core.warning(`AI 调用异常：${e.message}`);
    core.setOutput('need_ai', 'false');
  }
};
