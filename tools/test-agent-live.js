const __BASE = require('path').resolve(__dirname, '..');
/**
 * Agent 真实模型验收：用真 key 打真接口，统计工具调用成功率。
 *
 * key 不写进文件，从环境变量读：
 *   ZHIPU_KEY=xxx ZHIPU_MODEL=glm-4-flash node tools/test-agent-live.js
 */
const Module = require('module');

const KEY = String(process.env.ZHIPU_KEY || '').trim();
const MODEL = String(process.env.ZHIPU_MODEL || 'glm-4-flash').trim();
const BASE = String(process.env.ZHIPU_BASE || 'https://open.bigmodel.cn/api/paas/v4').trim();
if (!KEY) {
  console.error('缺少 ZHIPU_KEY 环境变量');
  process.exit(2);
}

const FN = (__BASE + '/cloudfunctions/campus');

/* ---------- mock 云数据库（与 test-ai-agent.js 同构） ---------- */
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
      const match = (d) => Object.keys(cond || {}).every((k) => d[k] === cond[k]);
      const q = { limit() { return q; }, get() { return Promise.resolve({ data: Object.values(col(name)).filter(match) }); } };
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 问题表：expect 指明「应该调用哪个工具」，none 表示不该调 */
const CASES = [
  { q: '我的订单到哪了', expect: 'get_my_orders' },
  { q: '我买的东西现在什么状态', expect: 'get_my_orders' },
  { q: '有人拍我的东西吗', expect: 'get_my_orders' },
  { q: '我有几笔订单', expect: 'get_my_orders' },
  { q: '我待交付的订单有哪些', expect: 'get_my_orders' },
  { q: '我卖出去的东西对方确认了吗', expect: 'get_my_orders' },
  { q: '商品 1 还在卖吗', expect: 'get_listing_detail' },
  { q: '帮我看看第 3 号商品多少钱', expect: 'get_listing_detail' },
  { q: '吉他还在卖吗', expect: 'search_listings' },
  { q: '有没有 200 以内的耳机', expect: 'search_listings' },
  { q: '平台现在有多少东西在卖', expect: 'get_platform_stats' },
  { q: '交易流程是怎样的', expect: 'none' },
  { q: '怎么发布闲置', expect: 'none' },
  { q: '平台有哪些分区', expect: 'none' }
];

(async () => {
  const app = require(FN + '/index.js');
  const db = require(FN + '/db.js');
  const ai = require(FN + '/ai.js');

  for (let i = 0; i < 40; i++) {
    const r = await app.main({ path: '/api/_setup', method: 'POST', data: {} });
    if (r.data && r.data.done) break;
  }
  const login = await app.main({ path: '/api/login', method: 'POST', data: { testUserId: 2 } });
  const uid = login.data.user.id;
  console.log('用户:', login.data.user.nickname, '(id=' + uid + ')');

  db.load().meta.config.ai = {
    baseUrl: BASE, model: MODEL, apiKey: KEY, agentEnabled: true
  };
  console.log('模型:', MODEL, '| 开关: on\n');

  // 埋点：包一层 runTool 记录模型到底调了什么
  const toolsMod = require(FN + '/ai-tools.js');
  const realRun = toolsMod.runTool;
  let called = [];
  // onHits 必须透传：少了这一层，Agent 会把商品卡片丢掉（真实链路里是有的）
  toolsMod.runTool = async function (name, args, user, onHits) {
    called.push({ name, args });
    return realRun(name, args, user, onHits);
  };

  let hit = 0, wrong = 0, miss = 0, errored = 0;
  const t0 = Date.now();

  for (let i = 0; i < CASES.length; i++) {
    const c = CASES[i];
    called = [];
    let r = null;
    const st = Date.now();
    try {
      r = await ai.generateReply({ id: uid, nickname: login.data.user.nickname }, c.q);
    } catch (e) {
      errored++;
      console.log(`  ✗ ${c.q} → 异常 ${e.message}`);
      continue;
    }
    const ms = Date.now() - st;
    const names = called.map((x) => x.name);
    const text = (r && r.text) || '';
    const via = (r && r.via) || 'fallback';

    let verdict;
    if (c.expect === 'none') {
      verdict = names.length === 0 ? 'OK' : 'WRONG';
    } else if (names.indexOf(c.expect) > -1) {
      verdict = 'OK';
    } else if (names.length) {
      verdict = 'WRONG';
    } else {
      verdict = 'MISS';
    }
    if (verdict === 'OK') hit++;
    else if (verdict === 'WRONG') wrong++;
    else miss++;

    console.log(`[${i + 1}/${CASES.length}] ${verdict.padEnd(5)} ${ms}ms  via=${via}  调用=[${names.join(',') || '无'}]`);
    console.log(`        Q: ${c.q}`);
    console.log(`        A: ${String(text).replace(/\n/g, ' ').slice(0, 90)}`);
    if (called.length) console.log(`        参数: ${JSON.stringify(called.map((x) => x.args))}`);
    console.log(`        卡片: ${(r && r.cards && r.cards.length) || 0} 张`);
    console.log('');
    await sleep(1500);   // 免费档限速，别打太快
  }

  const total = CASES.length;
  console.log('='.repeat(56));
  console.log(`命中 ${hit}/${total}  (${Math.round(hit / total * 100)}%)   调错 ${wrong}   该调没调 ${miss}   异常 ${errored}`);
  console.log(`总耗时 ${Math.round((Date.now() - t0) / 1000)}s`);
  process.exit(0);
})().catch((e) => {
  console.error('异常:', (e && e.stack) || e);
  process.exit(1);
});
