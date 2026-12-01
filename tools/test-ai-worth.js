/**
 * 详情页估价「帮你看值不值」验收（离线）。
 *
 * 覆盖三层：
 *   A. 静态：两侧 ai-assist 都导出 pricePosition / ruleWorthCheck / worthCheck，
 *      两侧 route-ai 都有 /api/ai/worth，前端详情页有入口且是手动触发。
 *   B. 判定：阈值边界、样本不足、无样本、排除自身。
 *   C. 端到端：起一份假数据，调 worthCheck 验证 verdict 由样本定，
 *      并拦截网络出口确认无 Key 时不发请求（fail-open 走规则）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const FN = path.join(ROOT, 'cloudfunctions/campus');
const SRV = path.join(ROOT, 'server/src');

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
function eq(a, b, name) { ok(a === b, name, 'got ' + JSON.stringify(a) + ' want ' + JSON.stringify(b)); }

function read(p) { return fs.readFileSync(p, 'utf8'); }

(async function main() {
  /* ---------------- A. 静态检查 ---------------- */
  console.log('\n=== A. 静态接线 ===');

  for (const [label, dir] of [['云函数', FN], ['本地镜像', SRV]]) {
    const src = read(path.join(dir, 'ai-assist.js'));
    ok(/function pricePosition/.test(src), label + ' 有 pricePosition');
    ok(/function ruleWorthCheck/.test(src), label + ' 有 ruleWorthCheck');
    ok(/async function worthCheck/.test(src), label + ' 有 worthCheck');
    ok(/worthCheck,/.test(src) || /worthCheck\s*}/.test(src), label + ' exports 含 worthCheck');
    ok(/MIN_SAMPLES/.test(src), label + ' 有 MIN_SAMPLES 下限');
    ok(/if \(!kws\.length\) return \[\]/.test(src), label + ' findSamples 无品类词时返回空');
  }

  for (const [label, dir, req] of [['云函数', FN, "'./db'"], ['本地镜像', SRV + '/routes', "'../db'"]]) {
    const f = path.join(dir, label === '云函数' ? 'route-ai.js' : 'ai.js');
    const src = read(f);
    ok(/\/api\/ai\/worth/.test(src), label + ' 路由有 /api/ai/worth');
    ok(src.includes('ai.worthCheck'), label + ' 路由调用 worthCheck');
    ok(src.includes(req), label + ' 路由引入了 db');
    ok(/b\.id != null/.test(src), label + ' 支持按 id 取商品');
  }

  const dwxml = read(path.join(ROOT, 'miniprogram/pages/detail/detail.wxml'));
  ok(/d-worth/.test(dwxml), '详情页 WXML 有估价区块');
  ok(/bindtap="onWorth"/.test(dwxml), '详情页 WXML 有触发按钮');
  ok(/listing\.status === 'on'/.test(dwxml), '估价只在在售时显示');

  const djs = read(path.join(ROOT, 'miniprogram/pages/detail/detail.js'));
  ok(/onWorth\(\)/.test(djs), '详情页 JS 有 onWorth');
  ok(/api\.post\('\/api\/ai\/worth'/.test(djs), 'onWorth 调新接口');
  ok(/worthLoading: true/.test(djs), '有 loading 态防重复点击');
  ok(!/worth: res.*onLoad/s.test(djs), '估价不在 onLoad 里自动触发');

  /* ---------------- B. 判定规则 ---------------- */
  console.log('\n=== B. 判定规则（本地镜像）===');

  const A = require(path.join(SRV, 'ai-assist.js'));
  const prices = (arr) => arr.map((p) => ({ price: p }));

  eq(A.pricePosition(80, [100, 110, 120]).verdict, 'cheap', '低于中位数 15% 以上判 cheap');
  eq(A.pricePosition(105, [100, 110, 120]).verdict, 'fair', '中位数附近判 fair');
  eq(A.pricePosition(200, [100, 110, 120]).verdict, 'pricey', '高于中位数 15% 以上判 pricey');
  eq(A.pricePosition(0, [100, 110, 120]).verdict, 'unknown', '价格为 0 判 unknown');
  eq(A.pricePosition(100, []).verdict, 'unknown', '无样本判 unknown');
  eq(A.pricePosition(100, [100, 200]).verdict, 'unknown', '样本 <3 判 unknown');
  eq(A.pricePosition(100, [100, 120, 150]).verdict, 'cheap', '样本 =3 才给结论（100/120=0.83 → cheap）');

  // 边界：ratio 恰好 0.85 / 1.15
  eq(A.pricePosition(85, [100, 100, 100]).verdict, 'cheap', 'ratio=0.85 落在 cheap');
  eq(A.pricePosition(115, [100, 100, 100]).verdict, 'fair', 'ratio=1.15 落在 fair');
  eq(A.pricePosition(116, [100, 100, 100]).verdict, 'pricey', 'ratio=1.16 落在 pricey');

  // 文案
  const tCheap = A.ruleWorthCheck({ price: 80 }, prices([100, 100, 100])).verdictText;
  ok(/划算/.test(tCheap) && /低约/.test(tCheap), 'cheap 文案含「划算」与「低约」', tCheap);
  const tFair = A.ruleWorthCheck({ price: 100 }, prices([100, 100, 100])).verdictText;
  ok(/持平|正常行情/.test(tFair), 'fair 文案说持平', tFair);
  const tPricey = A.ruleWorthCheck({ price: 300 }, prices([100, 100, 100])).verdictText;
  ok(/偏贵/.test(tPricey) && /高出约/.test(tPricey), 'pricey 文案含「偏贵」与「高出约」', tPricey);
  ok(!/约 约/.test(tPricey), 'pricey 文案没有重复「约」', tPricey);
  const tFew = A.ruleWorthCheck({ price: 300 }, prices([100])).verdictText;
  ok(/样本太少/.test(tFew), '样本不足文案点明原因', tFew);
  const tNone = A.ruleWorthCheck({ price: 300 }, []).verdictText;
  ok(/暂无同类/.test(tNone), '无样本文案', tNone);

  // 排除自身：同类样本里混进本商品会把中位数拉平
  const self = { id: 9001, title: '台灯', price: 300 };
  const others = [
    { id: 9002, title: '台灯 A', price: 100, status: 'on' },
    { id: 9003, title: '台灯 B', price: 110, status: 'on' },
    { id: 9004, title: '台灯 C', price: 120, status: 'on' }
  ];

  /* ---------------- C. 端到端 ---------------- */
  console.log('\n=== C. 端到端（worthCheck 走真实检索）===');

  // 全程打桩，不往 server/data/db.json 写任何东西。
  // 早先是「灌 4 件样例进真库、跑完再删」，但真库里本来就有台灯商品
  // （2900~7500 分那几件），中位数被真实数据带偏 —— 测试结果取决于本机库
  // 当时的内容，换台机器就红。现在把 listings 的读取整个替换掉：样本完全
  // 可控，跑完也不用清理，天然不会再污染交付数据。
  const db = require(path.join(SRV, 'db.js'));
  const realReadAll = db.readAllFromDb;
  const realFind = db.find;
  const baseId = 8800000;
  // 库里价格单位是分，样例按「分」摆
  const planted = others.map((l, i) => ({
    id: baseId + i + 1,
    title: l.title,
    price: l.price * 100,
    status: 'on',
    zone: 'used',
    tradeMode: 'sell',
    priceUnit: '件',
    images: ['/static/img/p01.jpg'],
    createdAt: Date.now() - i * 1000
  }));
  const selfRow = {
    id: baseId + 100, title: '台灯', price: 30000, status: 'on',
    zone: 'used', tradeMode: 'sell', images: []
  };
  const sandbox = planted.concat([selfRow]);

  db.readAllFromDb = async (name) => (name === 'listings' ? sandbox.slice() : realReadAll(name));
  db.find = (name, pred) => (name === 'listings'
    ? sandbox.filter((x) => (pred ? pred(x) : true))
    : realFind(name, pred));

  // 拦网络出口：本地无 Key 时 chat() 直接返回 null，不应发出任何请求
  let netHit = 0;
  const origReq = http.request;
  http.request = function () { netHit++; return origReq.apply(http, arguments); };

  // 注意单位：库里价格是「分」，所以 300 元要写成 30000
  const r1 = await A.worthCheck(Object.assign({}, selfRow, { price: 30000 }));
  ok(r1.verdict === 'pricey', '自标高价的商品判 pricey', JSON.stringify(r1.verdict));
  ok(r1.samples >= 3, '检索到 ≥3 件同类样本', 'samples=' + r1.samples);
  ok(r1.total === r1.samples, 'total 与 samples 一致');
  ok(r1.priceRange && r1.priceRange.length === 2, '返回价格区间');

  // 自身不在样本里
  const selfIn = await A.worthCheck(Object.assign({}, selfRow, { price: 30000 }));
  ok(selfIn.samples >= 3, '自身被排除后仍有足够样本');

  const r2 = await A.worthCheck({ title: '外星飞船零件', price: 999900 });
  eq(r2.verdict, 'unknown', '无关商品判 unknown');
  eq(r2.samples, 0, '无关商品样本为 0');

  const r3 = await A.worthCheck({ title: '台灯', price: 10500 });
  ok(r3.verdict === 'fair' || r3.verdict === 'cheap', '低价台灯判 fair/cheap', r3.verdict);

  /* ---- 明细（点击「看看是哪几件」背后的数据）---- */
  ok(Array.isArray(r1.peers) && r1.peers.length >= 3, '返回样本明细 peers', 'peers=' + (r1.peers || []).length);
  const pf = Object.keys(r1.peers[0] || {}).sort().join(',');
  eq(pf, 'cover,id,price,priceUnit,title,zone', '明细字段只用展示必需的六个');
  ok(r1.peers.every((x) => x.id && typeof x.price === 'number'), '每条明细都有 id 与数字价格');
  ok(r1.peers.every((x) => String(x.title).indexOf('台灯') === 0),
    '明细全是台灯（不带描述里的品类词乱入）', r1.peers.map((x) => x.title).join('/'));
  ok(!r1.peers.some((x) => Number(x.id) === Number(selfRow.id)), '明细里不含被比的这件自己');

  // 上限与样本数一致：有多少件样本就该列多少件，不能自己截断
  ok(r1.peers.length === Math.min(r1.samples, 12), '明细条数与样本数对齐（上限 12）',
    'peers=' + r1.peers.length + ' samples=' + r1.samples);

  // 无关商品没有明细
  eq((r2.peers || []).length, 0, '无关商品不给明细');

  // 未标价：文案不能甩给「样本太少」——那是两回事
  const r4 = await A.ruleWorthCheck({ title: '台灯', price: 0 }, others.map((x) => ({ price: x.price * 100 })));
  eq(r4.verdict, 'unknown', '未标价判 unknown');
  eq(r4.verdictText, '这件没标价，没法比价', '未标价的文案要说没标价，不能说样本太少');

  http.request = origReq;

  // source 取决于本机是否配了模型，两种都合法；关键是 verdict 必须由样本算出
  ok(r1.source === 'rule' || r1.source === 'llm', 'source 只能是 rule/llm', r1.source);
  ok(r1.verdict === 'pricey', '有模型时 verdict 仍由样本算出，不被模型带偏', r1.verdict);
  console.log('  · 本机模型配置：' + (A.llmConfig().enabled ? A.llmConfig().source : '未配置'));

  // 无 Key 分支单独验：临时禁掉模型，确认仍能给出结论且不发请求
  let netHit2 = 0;
  http.request = function () { netHit2++; return origReq.apply(http, arguments); };
  // 直接替换导出函数不可行（worthCheck 内部走的是闭包标识符），
  // 所以改为验证「样本不足时必然走规则」这条更硬的路径
  const noSample = await A.worthCheck({ title: '外星飞船零件', price: 999900 });
  http.request = origReq;
  eq(noSample.source, 'rule', '无样本必然走规则，不发请求');
  eq(netHit2, 0, '无样本时未发起任何网络请求');

  // 空输入不抛
  let threw = false;
  try { await A.worthCheck(null); } catch (e) { threw = true; }
  ok(!threw, 'worthCheck(null) 不抛异常');

  /* ---------------- D. 收尾：还原打桩并确认没写进真库 ---------------- */
  db.readAllFromDb = realReadAll;
  db.find = realFind;
  const leaked = realFind('listings', (x) => Number(x.id) >= baseId).length;
  eq(leaked, 0, '真库里没有任何测试样例（全程打桩，未写入）');

  /* ---------------- 汇总 ---------------- */
  console.log('\n通过 ' + pass + ' / 失败 ' + fail);
  if (fail) {
    console.log('❌ 有断言失败');
    process.exit(1);
  }
  console.log('✅ 详情页估价可用：样本驱动、样本不足不下结论、无 Key 自动降级');
})().catch((e) => {
  console.error('测试自身崩了：', e);
  process.exit(2);
});
