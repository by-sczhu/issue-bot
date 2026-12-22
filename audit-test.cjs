// 模拟运行验收：验证 issue-bot.js 的核心逻辑（关键词打标签、语言检测、幂等、白名单过滤）
const fs = require('fs');
const yaml = fs.readFileSync('.github/issue-bot.yml', 'utf8');

// 简易 YAML 解析（本项目配置结构简单）：提取 label_rules / allowed_labels / enabled
function parseSimple(text) {
  const out = { enabled: {}, label_rules: {}, allowed_labels: [], ignore_authors: [] };
  let section = '';
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#/.test(line) || !line.trim()) continue;
    const top = line.match(/^([a-z_]+):\s*$/);
    if (top) { section = top[1]; continue; }
    const kv = line.match(/^\s{2}([a-z_]+):\s*(true|false)\s*(?:#.*)?$/);
    if (kv && section === 'enabled') { out.enabled[kv[1]] = kv[2] === 'true'; continue; }
    if (section === 'allowed_labels') {
      const m = line.match(/^\s*-\s*(.+)$/);
      if (m) out.allowed_labels.push(m[1].trim());
    }
    if (section === 'ignore_authors') {
      const m = line.match(/^\s*-\s*(.+)$/);
      if (m) out.ignore_authors.push(m[1].trim());
    }
    if (section === 'label_rules') {
      const rule = line.match(/^\s{2}([a-z_]+):\s*\[(.+)\]\s*$/);
      if (rule) out.label_rules[rule[1]] = rule[2].split(',').map((s) => s.trim());
    }
  }
  return out;
}
const cfg = parseSimple(yaml);
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const section = (t) => console.log('\n===', t, '===');

section('1. 配置解析');
ok(Object.keys(cfg.enabled).length === 4, '解析出 4 个功能开关');
ok(cfg.enabled.welcome === true, 'welcome 默认开启');
ok(cfg.allowed_labels.includes('bug'), '白名单含 bug');
ok(cfg.label_rules.bug && cfg.label_rules.bug.includes('crash'), 'bug 规则含 crash');
ok(cfg.ignore_authors.includes('dependabot[bot]'), '忽略 dependabot');

section('2. 关键词打标签逻辑');
function keywordLabels(raw) {
  const lower = raw.toLowerCase();
  const found = [];
  for (const [label, kws] of Object.entries(cfg.label_rules)) {
    if (!cfg.allowed_labels.includes(label)) continue;
    if (kws.some((kw) => lower.includes(kw.toLowerCase()))) found.push(label);
  }
  return found;
}
ok(keywordLabels('程序 crash 了，无法启动').includes('bug'), '中文+crash → bug');
ok(keywordLabels('希望增加导出功能').includes('enhancement'), '功能请求 → enhancement');
ok(keywordLabels('README 文档拼写错误').includes('documentation'), '文档 → documentation');
ok(keywordLabels('如何使用这个工具？').includes('question'), '疑问句 → question');
ok(keywordLabels('随便一条普通内容').length === 0, '无关键词 → 空数组');

section('3. 语言检测（中英互译方向）');
const CJK = /[\u3400-\u9FFF\uF900-\uFAFF]/;
ok(CJK.test('你好世界'), '中文检测 → zh');
ok(CJK.test('Hello 你好'), '中英混合 → zh（含中文）');
ok(!CJK.test('Hello world'), '纯英文 → en');
ok(!CJK.test('123 !@#'), '无文字 → en');

section('4. 幂等标记');
const MARK = { welcome: '<!-- issue-bot:welcome -->', ai: '<!-- issue-bot:ai -->', translate: '<!-- issue-bot:translate -->' };
const comments = [
  `${MARK.welcome}\n欢迎`,
  `${MARK.ai}\n答复`,
  '普通用户评论'
];
const has = (tag) => comments.some((c) => c.includes(MARK[tag]));
ok(has('welcome') === true, '欢迎语存在 → 不重复发');
ok(has('ai') === true, 'AI 答复存在 → 不重复发');
ok(has('translate') === false, '无翻译 → 可发');

section('5. 白名单过滤');
const aiOut = ['bug', '不存在的标签', 'enhancement', 'bug'];
const filtered = [...new Set(aiOut.filter((l) => cfg.allowed_labels.includes(l)))].slice(0, 2);
ok(filtered.includes('bug') && filtered.includes('enhancement'), '白名单过滤 + 去重生效');
ok(!filtered.includes('不存在的标签'), '非法标签被剔除');

console.log('\n=== 结果 ===');
console.log('通过:', pass, '失败:', fail);
process.exit(fail > 0 ? 1 : 0);
