const __BASE = require('path').resolve(__dirname, '..');
/**
 * AI Agent（工具调用）端到端测试。
 *
 * 起一个本地假 OpenAI 兼容服务，按「有没有 tool 结果」决定返回 tool_calls 还是最终文本，
 * 验证：
 *   1) Agent 开关关闭时**不**下发 tools，行为与单轮一致
 *   2) 开关打开后模型能发起 tool_call，工具被真实执行
 *   3) 第二轮请求里回填了 assistant(tool_calls) 与 role='tool' 的结果
 *   4) glm 模型请求体带 thinking:{type:'disabled'}（否则默认思考模式会拖慢一倍）
 *   5) 模型死循环调工具时，第 5 轮不给 tools，强制收尾
 *   6) 工具参数非法时不抛异常，把错误回给模型
 */
const http = require('http');
const Module = require('module');

const FN = (__BASE + '/cloudfunctions/campus');

let bad = 0;
const ok = (m) => console.log('  ✓ ' + m);
const no = (m) => { console.log('  ❌ ' + m); bad++; };

/* ---------- mock 云数据库 ---------- */
const store = {};
function col(n) { if (!store[n]) store[n] = {}; return store[n]; }
function makeCollection(name) {
  return {
    doc(id) {
      return {
        set({ data }) { col(name)[String(id)] = Object.assign({ _id: String(id) }, data); return Promise.resolve({}); },
        get() {
          const d = col(name)[String(id)];
          if (!d) return Promise.reject(new Error('document does not exist'));
          return Promise.resolve({ data: d });
        },
        remove() { delete col(name)[String(id)]; return Promise.resolve({}); }
      };
    },
    where(cond) {
      const match = (d) => Object.keys(cond || {}).every((k) => {
        const v = d[k];
        if (Array.isArray(v)) return v.indexOf(cond[k]) > -1;
        return v === cond[k];
      });
      const q = {
        limit() { return q; },
        get() { return Promise.resolve({ data: Object.values(col(name)).filter(match) }); }
      };
      return q;
    },
    limit() { return { get: () => Promise.resolve({ data: Object.values(col(name)) }) }; },
    skip() { return this; },
    get() { return Promise.resolve({ data: Object.values(col(name)) }); }
  };
}
const fakeSdk = {
  DYNAMIC_CURRENT_ENV: 'mock', init() {}, getWXContext: () => ({}),
  database: () => ({ collection: makeCollection, createCollection(n) { col(n); return Promise.resolve({}); } })
};
const origLoad = Module._load;
Module._load = function (r) { if (r === 'wx-server-sdk') return fakeSdk; return origLoad.apply(this, arguments); };

/* ---------- mock LLM ---------- */
const reqLog = [];
let mode = 'twoRound';     // twoRound | loop | badArgs
const llmServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { body = null; }
    reqLog.push(body || {});
    const msgs = (body && body.messages) || [];
    const hasToolResult = msgs.some((m) => m && m.role === 'tool');
    const send = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (body && body.tools && !hasToolResult) {
      // 第一轮：发起工具调用
      const args = mode === 'badArgs'
        ? JSON.stringify({ listingId: '一号' })
        : JSON.stringify({ role: 'buyer' });
      const name = mode === 'badArgs' ? 'get_listing_detail' : 'get_my_orders';
      return send({
        choices: [{
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'call_1', type: 'function', function: { name, arguments: args } }]
          }
        }]
      });
    }

    if (mode === 'loop' && body && body.tools) {
      // 一直要工具，用来验证轮次上限
      return send({
        choices: [{
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'get_my_orders', arguments: '{}' } }]
          }
        }]
      });
    }

    return send({
      choices: [{
        message: { role: 'assistant', content: '【Agent回复】你买的索尼耳机还在待交付，对方是陈奕辰，可以提醒他一下。' }
      }]
    });
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await new Promise((r) => llmServer.listen(0, '127.0.0.1', r));
  const port = llmServer.address().port;
  const baseUrl = 'http://127.0.0.1:' + port + '/v1';
  console.log('mock LLM: ' + baseUrl);

  const app = require(FN + '/index.js');
  const db = require(FN + '/db.js');
  const aiTools = require(FN + '/ai-tools.js');

  console.log('\n=== 0. 工具层自检 ===');
  {
    if (aiTools.TOOLS.length === 4) ok('工具数 4：' + aiTools.TOOL_NAMES.join('、'));
    else no('工具数应为 4，实际 ' + aiTools.TOOLS.length);

    const sb = await aiTools.runTool('search_listings', { keyword: '耳机', budgetMax: '200元' }, {});
    if (sb && sb.error && /数字/.test(sb.error)) ok('预算传「200元」被拒：' + sb.error);
    else no('非法 budgetMax 没被拦住');
    const r = await aiTools.runTool('get_listing_detail', { listingId: '一号' }, {});
    if (r && r.error && /正整数/.test(r.error)) ok('非法参数被拒：' + r.error);
    else no('非法 listingId 没被拦住: ' + JSON.stringify(r));
    const r2 = await aiTools.runTool('no_such_tool', {}, {});
    if (r2 && r2.error) ok('未知工具被拒');
    else no('未知工具没被拦住');
  }

  console.log('\n=== 1. 初始化 + 登录 ===');
  for (let i = 0; i < 40; i++) {
    const r = await app.main({ path: '/api/_setup', method: 'POST', data: {} });
    if (r.data && r.data.done) break;
  }
  const login = await app.main({ path: '/api/login', method: 'POST', data: { testUserId: 2 } });
  const token = login.data.token;
  ok('登录: ' + login.data.user.nickname);

  const open = await app.main({ path: '/api/conversations/open', method: 'POST', data: {}, token });
  const conv = open.data.conversation;
  ok('AI 会话 id=' + conv.id);

  const ai = require(FN + '/ai.js');

  console.log('\n=== 1.5 检索与统计工具（数据就绪后） ===');
  {
    const sr = await aiTools.runTool('search_listings', { keyword: '耳机' }, {});
    if (sr && Array.isArray(sr.listings) && sr.listings.length) {
      ok('search_listings 匹配 ' + sr.matched + ' 件，返回 ' + sr.returned + ' 件');
    } else {
      no('search_listings 返回值不对: ' + JSON.stringify(sr).slice(0, 100));
    }

    const budget = await aiTools.runTool('search_listings', { keyword: '耳机', budgetMax: 200 }, {});
    if (budget && Array.isArray(budget.listings) && budget.listings.length <= sr.listings.length) {
      ok('预算过滤生效：' + sr.returned + ' 件 → ' + budget.returned + ' 件');
    } else {
      no('预算过滤异常');
    }

    const st = await aiTools.runTool('get_platform_stats', {}, {});
    if (st && st.onSaleListings > 0 && Array.isArray(st.zones) && st.zones.length) {
      ok('get_platform_stats 在售 ' + st.onSaleListings + ' 件 / 分区 ' + st.zones.length + ' 个');
    } else {
      no('get_platform_stats 返回值不对: ' + JSON.stringify(st).slice(0, 100));
    }
  }

  console.log('\n=== 2. 开关关闭时不下发 tools ===');
  db.load().meta.config.ai = { baseUrl, model: 'glm-4.7-flash', apiKey: 'sk-test', agentEnabled: false };
  reqLog.length = 0;
  {
    const r = await ai.generateReply({ id: 2, nickname: '林小满' }, '我的订单到哪了');
    if (r && r.text) ok('回复: ' + String(r.text).slice(0, 40));
    else no('没有回复');
    const first = reqLog[0] || {};
    if (!first.tools) ok('未下发 tools（走单轮）');
    else no('开关关闭却下发了 tools');
    if (r && r.via !== 'agent') ok('未标记 via=agent');
    else no('不该走 Agent');
  }

  console.log('\n=== 3. 意图明确 → 预执行工具 → 一次请求出答案 ===');
  db.load().meta.config.ai = { baseUrl, model: 'glm-4.7-flash', apiKey: 'sk-test', agentEnabled: true };
  reqLog.length = 0;
  {
    const r = await ai.generateReply({ id: 2, nickname: '林小满' }, '我买的东西到哪了');
    if (r && r.via === 'agent') ok('走了 Agent，轮次=' + r.rounds);
    else no('没走 Agent：' + JSON.stringify(r).slice(0, 120));

    // 意图命中「我买的东西」→ 代码先执行 get_my_orders，把结果注入 messages，
    // 所以只需要 1 次模型请求就能出答案（原来靠模型自己决定要 2 次）
    if (reqLog.length === 1) ok('预执行后只发 1 次模型请求');
    else no('应该 1 次请求，实际 ' + reqLog.length);

    const first = reqLog[0] || {};
    if (Array.isArray(first.tools) && first.tools.length === 4) ok('请求下发 4 个工具（模型仍可补查）');
    else no('没下发 4 个工具，实际 ' + (Array.isArray(first.tools) ? first.tools.length : 0));

    if (first.tool_choice === 'auto') ok('tool_choice=auto（不依赖平台「强制」语义）');
    else no('tool_choice 异常：' + JSON.stringify(first.tool_choice));

    if (first.thinking && first.thinking.type === 'disabled') ok('glm 模型已关闭思考模式');
    else no('没带 thinking:{type:disabled}');

    const msgs = first.messages || [];
    const asst = msgs.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    const toolMsg = msgs.find((m) => m.role === 'tool');
    if (asst) ok('预执行结果已回填 assistant(tool_calls)');
    else no('缺 assistant(tool_calls)');
    if (toolMsg) {
      ok('预执行结果已回填 role=tool');
      let parsed = null;
      try { parsed = JSON.parse(toolMsg.content); } catch (e) {}
      if (parsed && Array.isArray(parsed.orders) && parsed.orders.length) {
        ok('工具返回真实订单 ' + parsed.total + ' 笔，首条：' + parsed.orders[0].title.slice(0, 16));
        if (/索尼/.test(JSON.stringify(parsed.orders))) ok('订单里能查到索尼耳机');
        else no('工具结果里没有预期订单');
      } else {
        no('tool 结果不是订单结构: ' + String(toolMsg.content).slice(0, 100));
      }
    } else {
      no('缺 role=tool 的结果');
    }
  }

  console.log('\n=== 4. 参数非法时工具回错误、不崩 ===');
  mode = 'badArgs';
  reqLog.length = 0;
  {
    const r = await ai.generateReply({ id: 2, nickname: '林小满' }, '这件还在吗');
    if (r && r.text) ok('仍然给出了回复: ' + String(r.text).slice(0, 30));
    else no('参数非法导致整体失败');
    const second = reqLog[1] || {};
    const toolMsg = (second.messages || []).find((m) => m.role === 'tool');
    if (toolMsg && /error/.test(toolMsg.content)) ok('错误被回给模型：' + String(toolMsg.content).slice(0, 60));
    else no('没有把错误回给模型');
  }

  console.log('\n=== 5. 死循环调工具 → 第 5 轮强制收尾 ===');
  mode = 'loop';
  reqLog.length = 0;
  {
    const r = await ai.generateReply({ id: 2, nickname: '林小满' }, '一直查');
    // 上限从 3 提到 5，同时有 8 秒时间预算兜底；mock 响应很快，会跑满 5 轮
    if (reqLog.length === 5) ok('正好 5 次请求后停止');
    else no('轮次上限失效，请求 ' + reqLog.length + ' 次');
    const lastReq = reqLog[4] || {};
    if (!lastReq.tools) ok('第 5 轮不再下发 tools');
    else no('第 5 轮仍然带 tools，会无限循环');
    if (r && r.text) ok('最终有回复（回落成功）');
    else no('没有回复');
  }

  console.log('\n=== 6. 通过发消息接口走完整链路 ===');
  mode = 'twoRound';
  reqLog.length = 0;
  {
    const before = Object.keys(store.messages).length;
    const send = await app.main({
      path: '/api/conversations/' + conv.id + '/messages', method: 'POST',
      data: { content: '我的订单到哪了', type: 'text' }, token
    });
    if (send.code !== 0) no('发消息失败: ' + send.message);
    else {
      await sleep(300);
      const msgs = Object.values(store.messages)
        .filter((m) => m.convId === conv.id && m.senderId !== 2)
        .sort((a, b) => a.id - b.id);
      const last = msgs[msgs.length - 1];
      if (last && /【Agent回复】/.test(String(last.content))) {
        ok('会话里落库了 Agent 回复：' + String(last.content).slice(0, 34));
      } else {
        no('落库的回复不是 Agent 的：' + (last ? String(last.content).slice(0, 60) : '（无）'));
      }
      ok('消息数 ' + before + ' → ' + Object.keys(store.messages).length);
    }
  }

  llmServer.close();
  console.log('\n' + (bad ? '❌ 失败 ' + bad + ' 项' : '✅ 全部通过（Agent 工具调用链路）'));
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error('测试异常:', e && e.stack || e);
  process.exit(1);
});
