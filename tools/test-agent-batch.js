'use strict';
/**
 * Agent 批量评测：跑一组问题，统计「工具命中率 / 参数合法率 / 耗时 / 降级次数」。
 *
 * 为什么要有这个脚本
 * ------------------
 * 单跑 10 条一次全过不能说明问题：模型有随机性，同一句话重复问结果可能不同。
 * 评委会问「你怎么证明模型真的调了工具」，只有批量数据和落盘记录能回答。
 *
 * 用法
 * ----
 *   ZHIPU_KEY=xxx node tools/test-agent-batch.js
 *   ZHIPU_KEY=xxx LIMIT=6 GAP=1500 node tools/test-agent-batch.js   # 先小规模试
 *
 * 环境变量
 * --------
 *   ZHIPU_KEY / AI_API_KEY  模型 key（不写进文件）
 *   MODEL                   主模型，默认 glm-4-flash
 *   LIMIT                   只跑前 N 条
 *   REPEAT                  每条重复次数，默认 1
 *   GAP                     两次请求之间的间隔毫秒，默认 1500（避免撞限流）
 *   OUT                     报告路径，默认项目根 AGENT-EVAL.md
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const KEY = String(process.env.ZHIPU_KEY || process.env.AI_API_KEY || '').trim();
const MODEL = String(process.env.MODEL || 'glm-4-flash').trim();
const LIMIT = Number(process.env.LIMIT || 0);
const REPEAT = Math.max(1, Number(process.env.REPEAT || 1));
const GAP = Math.max(0, Number(process.env.GAP || 1500));
const OUT = String(process.env.OUT || path.join(ROOT, 'AGENT-EVAL.md'));

if (!KEY) {
  // 无 key 时优雅跳过，不阻塞 `for f in tools/test-*.js` 这类批量回归
  console.log('跳过（未设置 ZHIPU_KEY）：本脚本需要真实模型 key 才能跑。');
  console.log('用法：ZHIPU_KEY=xxx node tools/test-agent-batch.js');
  process.exit(0);
}

const db = require(path.join(ROOT, 'server/src/db'));
const ai = require(path.join(ROOT, 'server/src/ai'));

/** 用例：q=问题，expect=期望调用的工具（null 表示不该调工具） */
const CASES = [
  // —— 该查订单（8）——
  { q: '我的订单到哪了', expect: 'get_my_orders' },
  { q: '我买的东西现在什么状态', expect: 'get_my_orders' },
  { q: '有人拍我的东西吗', expect: 'get_my_orders' },
  { q: '我有几笔订单', expect: 'get_my_orders' },
  { q: '我待交付的订单有哪些', expect: 'get_my_orders' },
  { q: '我卖出去的东西对方确认了吗', expect: 'get_my_orders' },
  { q: '我待确认的订单还需要做什么', expect: 'get_my_orders' },
  { q: '帮我看下我卖的耳机那笔单', expect: 'get_my_orders' },

  // —— 该查具体商品（3）——
  { q: '商品 1 还在卖吗', expect: 'get_listing_detail' },
  { q: '第 3 号商品多少钱', expect: 'get_listing_detail' },
  { q: '编号 45 的东西是什么', expect: 'get_listing_detail' },

  // —— 该搜索（3）——
  { q: '帮我找自行车', expect: 'search_listings' },
  { q: '有没有 200 以内的耳机', expect: 'search_listings' },
  { q: '谁在卖考研资料', expect: 'search_listings' },

  // —— 该看平台概况（3）——
  { q: '平台现在有多少东西在卖', expect: 'get_platform_stats' },
  { q: '哪个分区商品最多', expect: 'get_platform_stats' },
  { q: '平台有多少用户', expect: 'get_platform_stats' },

  // —— 不该调工具，直接答（8）——
  { q: '怎么发布闲置', expect: null },
  { q: '怎么查看订单', expect: null },
  { q: '支付方式有哪些', expect: null },
  { q: '怎么拼单', expect: null },
  { q: '遇到骗子怎么办', expect: null },
  { q: '你好', expect: null },
  { q: '你们平台是做什么的', expect: null },
  { q: '人工客服怎么联系', expect: null }
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 挑一个真实有订单的用户，避免「用户没有订单」干扰命中率统计 */
function pickUser() {
  try {
    const orders = db.find('orders', () => true) || [];
    const o = orders.filter((x) => x && x.buyerId)[0];
    if (o) {
      const u = db.findById('users', o.buyerId);
      if (u) return u;
    }
  } catch (e) { /* 忽略 */ }
  try { return db.findById('users', 2) || { id: 2, nickname: '同学' }; } catch (e) { return { id: 2, nickname: '同学' }; }
}

(async () => {
  // 配置注入：key 走环境变量，只把 agentEnabled 打开
  process.env.AI_API_KEY = KEY;
  process.env.AI_MODEL = MODEL;
  const m = db.load();
  m.meta = m.meta || {};
  m.meta.config = m.meta.config || {};
  m.meta.config.ai = Object.assign({}, m.meta.config.ai, { agentEnabled: true });

  const user = pickUser();
  const cases = LIMIT > 0 ? CASES.slice(0, LIMIT) : CASES;

  console.log('模型 %s | 用户 %s(#%s) | 用例 %d 条 × %d 次 | 间隔 %dms',
    MODEL, user.nickname, user.id, cases.length, REPEAT, GAP);
  console.log('─'.repeat(78));

  const rows = [];
  let n = 0;
  for (const c of cases) {
    for (let k = 0; k < REPEAT; k++) {
      n++;
      const t0 = Date.now();
      let r = null;
      let err = '';
      try {
        r = await ai.generateReply(user, c.q);
      } catch (e) {
        err = e && e.message ? e.message : '异常';
      }
      const ms = Date.now() - t0;
      const got = (r && r.tools) || [];
      const via = (r && r.via) || 'fallback';
      const toolErrors = (r && r.toolErrors) || [];

      let ok;
      if (c.expect === null) ok = got.length === 0;
      else ok = got.indexOf(c.expect) > -1;

      rows.push({ q: c.q, expect: c.expect, got, via, ms, ok, err, toolErrors, text: (r && r.text) || '' });
      // 注意：Node 的 console.log 不支持 %-6s 这类对齐占位符，会原样打印，所以手工 pad
      console.log(
        (ok ? '✓' : '✗') + ' ' + String(n).padStart(2, '0') + '  ' +
        String(via).padEnd(9) + ' ' +
        (got.length ? got.join('+') : (c.expect === null ? '(未调工具)' : '(未调)')).padEnd(24) +
        String(ms).padStart(5) + 'ms  ' + c.q
      );
      if (err) console.log('     异常：' + err);
      if (toolErrors.length) console.log('     工具报错：' + toolErrors.join(' | '));

      if (n < cases.length * REPEAT) await sleep(GAP);
    }
  }

  // ---- 汇总 ----
  const expectTool = rows.filter((x) => x.expect !== null);
  const expectNone = rows.filter((x) => x.expect === null);
  const hit = expectTool.filter((x) => x.ok).length;
  const quiet = expectNone.filter((x) => x.ok).length;
  const agentRuns = rows.filter((x) => x.via === 'agent').length;
  const totalToolCalls = rows.reduce((s, x) => s + x.got.length, 0);
  const badArgs = rows.reduce((s, x) => s + x.toolErrors.length, 0);
  const msList = rows.map((x) => x.ms).sort((a, b) => a - b);
  const p50 = msList[Math.floor(msList.length * 0.5)] || 0;
  const p90 = msList[Math.floor(msList.length * 0.9)] || 0;
  const maxMs = msList[msList.length - 1] || 0;
  const avg = Math.round(msList.reduce((s, v) => s + v, 0) / (msList.length || 1));

  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0) + '%';

  const summary = {
    runs: rows.length,
    agentRate: pct(agentRuns, rows.length),
    toolHitRate: pct(hit, expectTool.length),
    quietRate: pct(quiet, expectNone.length),
    badArgRate: pct(badArgs, totalToolCalls),
    avg, p50, p90, maxMs
  };

  console.log('\n' + '═'.repeat(78));
  console.log('跑次 %d | Agent 生效 %s | 工具命中 %s (%d/%d) | 不该调却调 %s',
    summary.runs, summary.agentRate, summary.toolHitRate, hit, expectTool.length,
    pct(expectNone.length - quiet, expectNone.length));
  console.log('参数报错 %s (%d/%d) | 耗时 平均 %dms / P50 %dms / P90 %dms / 最慢 %dms',
    summary.badArgRate, badArgs, totalToolCalls, avg, p50, p90, maxMs);

  const miss = expectTool.filter((x) => !x.ok);
  if (miss.length) {
    console.log('\n未命中明细：');
    miss.forEach((x) => console.log('  - [' + x.expect + '] 「' + x.q + '」实际调了 ' + (x.got.join('+') || '无')));
  }

  // ---- 落盘 ----
  const now = new Date();
  const ts = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' +
    String(now.getDate()).padStart(2, '0') + ' ' + String(now.getHours()).padStart(2, '0') + ':' +
    String(now.getMinutes()).padStart(2, '0');

  const lines = [];
  lines.push('# AI 客服 Agent 实测记录');
  lines.push('');
  lines.push('> 本文件由 `tools/test-agent-batch.js` 自动生成，可复现。');
  lines.push('');
  lines.push('| 项 | 值 |');
  lines.push('|---|---|');
  lines.push('| 测试时间 | ' + ts + ' |');
  lines.push('| 模型 | ' + MODEL + ' |');
  lines.push('| 用例 | ' + cases.length + ' 条 × ' + REPEAT + ' 次 = ' + rows.length + ' 次 |');
  lines.push('| Agent 生效比例 | ' + summary.agentRate + ' |');
  lines.push('| **工具命中率** | **' + summary.toolHitRate + '**（' + hit + '/' + expectTool.length + '） |');
  lines.push('| 不该调工具时未调 | ' + summary.quietRate + '（' + quiet + '/' + expectNone.length + '） |');
  lines.push('| 参数报错率 | ' + summary.badArgRate + '（' + badArgs + '/' + totalToolCalls + ' 次调用） |');
  lines.push('| 耗时 | 平均 ' + avg + 'ms / P50 ' + p50 + 'ms / P90 ' + p90 + 'ms / 最慢 ' + maxMs + 'ms |');
  lines.push('');
  lines.push('## 逐条结果');
  lines.push('');
  lines.push('| # | 问题 | 期望工具 | 实际调用 | 通道 | 耗时 | 结果 |');
  lines.push('|---|---|---|---|---|---|---|');
  rows.forEach((x, i) => {
    lines.push('| ' + (i + 1) + ' | ' + x.q + ' | ' + (x.expect || '（不调）') + ' | ' +
      (x.got.join(' + ') || '—') + ' | ' + x.via + ' | ' + x.ms + 'ms | ' + (x.ok ? '✓' : '✗') + ' |');
  });
  lines.push('');
  lines.push('## 复现方式');
  lines.push('');
  lines.push('```');
  lines.push('ZHIPU_KEY=<你的 key> node tools/test-agent-batch.js');
  lines.push('```');
  lines.push('');
  lines.push('key 从环境变量读取，不落盘、不进代码包。');

  fs.writeFileSync(OUT, lines.join('\n'), 'utf8');
  console.log('\n报告已写入：' + OUT);

  // 命中率低于 80% 用非零退出码，方便 CI/手工判断
  process.exit(expectTool.length && hit / expectTool.length < 0.8 ? 1 : 0);
})();
