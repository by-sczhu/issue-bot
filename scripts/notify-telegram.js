/**
 * 把 issue 事件推送到 Telegram 群（通过 Telegram Worker 的 /send_message 端点）
 * 在 actions/github-script 环境中运行，注入 { github, context, core }。
 * 仅在配置了 vars.TELEGRAM_WORKER_URL 时由 workflow 调用。
 */

module.exports = async function notifyTelegram({ github, context, core }) {
  const url = process.env.TELEGRAM_WORKER_URL || '';
  const secret = process.env.TELEGRAM_WORKER_SECRET || '';
  if (!url) {
    core.info('未配置 TELEGRAM_WORKER_URL，跳过推送');
    return;
  }

  const isIssue = context.eventName === 'issues';
  if (!isIssue) return;

  const action = context.payload.action;
  const issue = context.payload.issue;
  if (!issue) return;
  // 只推送值得通知的事件，避免噪音
  if (!['opened', 'reopened', 'labeled', 'closed'].includes(action)) return;

  const actionText = {
    opened: '🆕 新 issue',
    reopened: '♻️ 重新打开',
    labeled: '🏷️ 标签变更',
    closed: '✅ 已关闭'
  }[action] || 'issue 更新';

  const repo = `${context.repo.owner}/${context.repo.repo}`;
  const text = [
    `<b>${actionText}</b> · ${repo}`,
    `#${issue.number} ${escapeHtml(issue.title || '')}`,
    '',
    (issue.body || '').slice(0, 400).replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    '',
    `<a href="${issue.html_url}">查看 issue</a>`
  ].join('\n');

  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/send_message`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Worker-Secret': secret
      },
      body: JSON.stringify({ text, parse_mode: 'HTML' }),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) {
      core.warning(`Telegram 推送失败：HTTP ${res.status} ${await res.text()}`);
    } else {
      core.info('已推送到 Telegram 群');
    }
  } catch (e) {
    core.warning(`Telegram 推送异常：${e.message}`);
  }
};

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
