const __BASE = require('path').resolve(__dirname, '..');
/**
 * 首页推荐标签 → 商品列表（不是话题页）回归测试。
 *
 * 真实问题（2026-11-30 用户反馈）：
 *   首页「为你推荐」下面那行 #换物 #租借 #毕业季 … 点进去是**话题聚合页**，
 *   看到的是帖子。用户的原话：「这里的标签跳转的怎么是帖子的，不应该是商品的吗，
 *   毕竟是在商品页」「首页的那些标签都是商品里的标签，点进去后所看到的
 *   都是带有该标签的商品」。
 *
 * 根因两处：
 *   ① 前端：标签 chip 绑的是 goTopic（/pages/circle-detail/circle-detail?topic=），
 *      与下面「热门话题」的卡片共用同一个方法 —— 接错线。
 *   ② 后端：/api/listings 根本没有 tag 筛选参数，只有 keyword 模糊匹配。
 *      就算前端跳到 zone 页也筛不出「带这个标签的商品」。
 *
 * 本测试守五件事：
 *   A) 标签行绑的是 goTag，不是 goTopic
 *   B) goTag 跳 zone 页并带 tag 参数
 *   C) recTags 的数据来源确实是「商品标签」（listing.tags 聚合）
 *   D) zone 页接受 tag 参数并传给接口
 *   E) 云函数 /api/listings 支持 tag 精确筛选（不是 includes）
 *
 * 用法：node tools/test-tag-nav.js   （离线）
 */
const Module = require('module');
const fs = require('fs');

const ROOT = __BASE;
const FN = ROOT + '/cloudfunctions/campus';

let bad = 0;
const ok = (m) => console.log('  ✓ ' + m);
const no = (m) => { console.log('  ❌ ' + m); bad++; };

/* 读取源文件 */
const idxWxml = fs.readFileSync(ROOT + '/miniprogram/pages/index/index.wxml', 'utf8');
const idxJs = fs.readFileSync(ROOT + '/miniprogram/pages/index/index.js', 'utf8');
const zoneJs = fs.readFileSync(ROOT + '/miniprogram/pages/zone/zone.js', 'utf8');
const extJs = fs.readFileSync(FN + '/route-extend.js', 'utf8');
const tradeJs = fs.readFileSync(FN + '/route-trade.js', 'utf8');
const srvTradeJs = fs.readFileSync(ROOT + '/server/src/routes/trade.js', 'utf8');

/* ---------- mock 云数据库（跑真实接口） ---------- */
const store = {};
const col = (n) => (store[n] = store[n] || {});
const copy = (d) => JSON.parse(JSON.stringify(d));
function makeCollection(name) {
  return {
    doc(id) {
      return {
        set({ data }) { col(name)[String(id)] = Object.assign({ _id: String(id) }, copy(data)); return Promise.resolve({}); },
        get() { const d = col(name)[String(id)]; return d ? Promise.resolve({ data: copy(d) }) : Promise.reject(new Error('not found')); },
        remove() { delete col(name)[String(id)]; return Promise.resolve({}); }
      };
    },
    where(cond) {
      const match = (d) => Object.keys(cond || {}).every((k) => d[k] === cond[k]);
      const q = { limit() { return q; }, skip() { return q; }, get() { return Promise.resolve({ data: Object.values(col(name)).filter(match).map(copy) }); } };
      return q;
    },
    limit() { return { skip() { return this; }, get: () => Promise.resolve({ data: Object.values(col(name)).map(copy) }) }; },
    skip() { return this; },
    get() { return Promise.resolve({ data: Object.values(col(name)).map(copy) }); }
  };
}
const fakeSdk = {
  DYNAMIC_CURRENT_ENV: 'mock', init() { }, getWXContext: () => ({}),
  database: () => ({ collection: makeCollection, createCollection(n) { col(n); return Promise.resolve({}); } })
};
const origLoad = Module._load;
Module._load = function (r) { if (r === 'wx-server-sdk') return fakeSdk; return origLoad.apply(this, arguments); };

(async () => {
  console.log('=== A. 首页标签行绑的是 goTag（不是 goTopic） ===');
  /* 精确摘出 rt 标签那一行，避免误扫到下面「热门话题」的 topic-card
     —— 后者本来就该绑 goTopic，扫整篇一定误报。 */
  const rtLine = (idxWxml.match(/<view class="rt"[^>]*>[^<]*<\/view>/) || [])[0] || '';
  if (!rtLine) no('找不到推荐标签 chip（class="rt" 的节点）');
  else {
    if (/bindtap="goTag"/.test(rtLine)) ok('★ 标签 chip 绑 goTag');
    else no('★ 标签 chip 仍绑 ' + ((rtLine.match(/bindtap="(\w+)"/) || [])[1] || '?') + '（要的是 goTag）');
    if (/bindtap="goTopic"/.test(rtLine)) no('★ 标签 chip 仍绑 goTopic（跳话题聚合页 → 看到的是帖子）');
    else ok('标签 chip 不再绑 goTopic');
    if (/data-name=/.test(rtLine)) ok('标签 chip 带 data-name（能拿到标签名）');
    else no('标签 chip 没带 data-name，goTag 取不到标签');
  }
  /* 热门话题卡片必须仍然绑 goTopic —— 那才是真正的话题入口，别修反了 */
  const topicLine = (idxWxml.match(/<view class="topic-card"[^>]*>/) || [])[0] || '';
  if (topicLine && /bindtap="goTopic"/.test(topicLine)) ok('热门话题卡片仍绑 goTopic（没被连带改坏）');
  else no('热门话题卡片丢了 goTopic（改过界了）');

  console.log('\n=== B. goTag 跳 zone 页并带 tag 参数 ===');
  const goTag = (idxJs.match(/goTag\s*\(e\)\s*\{[\s\S]*?\n\s{2}\},/) || [])[0] || '';
  if (!goTag) no('index.js 没有 goTag 方法');
  else {
    if (/\/pages\/zone\/zone/.test(goTag)) ok('★ 跳商品列表页（pages/zone/zone）');
    else no('★ goTag 没跳 zone 页');
    if (/tag=/.test(goTag)) ok('带 tag 参数');
    else no('没带 tag 参数 → zone 页不知道筛哪个标签');
    if (/circle-detail/.test(goTag)) no('★ goTag 里出现 circle-detail（还是话题页）');
    else ok('goTag 不跳话题页');
  }

  console.log('\n=== C. recTags 的数据来源是商品标签 ===');
  /* 后端：topTags 来自 buildProfile 的 tagScore，而 tagScore 只累加 listing.tags */
  if (/for \(const t of \(l\.tags \|\| \[\]\)\) tagScore\[t\]/.test(extJs)) {
    ok('★ tagScore 由 listing.tags 累加 → recTags 就是商品标签');
  } else no('★ 找不到 tagScore 从 listing.tags 累加的证据（来源可疑）');
  if (/topTags:\s*Object\.keys\(profile\.tagScore/.test(extJs)) ok('topTags 取自 tagScore');
  else no('topTags 不是取自 tagScore');

  console.log('\n=== D. zone 页接受 tag 参数并传给接口 ===');
  if (/opts\.tag/.test(zoneJs)) ok('onLoad 读 opts.tag');
  else no('zone 页没读 opts.tag');
  if (/decodeURIComponent\(opts\.tag\)/.test(zoneJs)) ok('★ 对 tag 做 decodeURIComponent（中文标签必须解码）');
  else no('★ 没解码 tag，中文标签会变成 %E6%8D%A2%E7%89%A9 这样的乱码标题');
  if (/tag:\s*''/.test(zoneJs)) ok('data 里有 tag 字段');
  else no('data 里没有 tag 字段');
  if (/q\.push\('tag=' \+ encodeURIComponent\(this\.data\.tag\)\)/.test(zoneJs)) ok('fetch 把 tag 带进请求');
  else no('fetch 没带 tag 参数');
  if (/clearTag\s*\(\)/.test(zoneJs)) ok('有 clearTag（标签可取消）');
  else no('没有 clearTag → 进到标签页就出不来');

  console.log('\n=== E. /api/listings 支持 tag 精确筛选 ===');
  /* 真实请求验证：用演示库里的真实标签跑一遍 */
  const demo = require(ROOT + '/server/data/db.demo.json');
  const listings = demo.listings || [];
  const tagCount = {};
  listings.forEach((l) => (l.tags || []).forEach((t) => { tagCount[t] = (tagCount[t] || 0) + 1; }));
  const topTag = Object.keys(tagCount).sort((a, b) => tagCount[b] - tagCount[a])[0];
  if (topTag) ok('演示库里有真实商品标签（最多的：#' + topTag + '，' + tagCount[topTag] + ' 件）');
  else no('演示库商品没有 tags 字段');

  /* 载入云函数，写入演示库、按 tag 请求 /api/listings */
  const app = require(FN + '/index.js');
  for (let i = 0; i < 40; i++) {
    const r = await app.main({ path: '/api/_setup', method: 'POST', data: {} });
    if (r.data && r.data.done) break;
  }
  if (topTag) {
    const onCount = listings.filter((l) => l.status === 'on' && (l.tags || []).indexOf(topTag) > -1).length;
    const res = await app.main({ path: '/api/listings?tag=' + encodeURIComponent(topTag) + '&pageSize=50', method: 'GET', data: {} });
    const got = (res.data && res.data.list) || [];
    if (!got.length) {
      no('★ 按 tag 请求返回 0 条（tag 筛选没生效）—— 期望在售 ' + onCount + ' 件');
    } else {
      const allHave = got.every((l) => (l.tags || []).indexOf(topTag) > -1);
      if (allHave) ok('★ 返回的 ' + got.length + ' 件**全部带 #' + topTag + ' 标签**（精确筛选生效）');
      else {
        const polluted = got.filter((l) => (l.tags || []).indexOf(topTag) === -1);
        no('★ 返回结果里混进了不带该标签的商品 ' + polluted.length + ' 件（例：「' +
          String((polluted[0] || {}).title || '').slice(0, 20) + '」tags=' + JSON.stringify((polluted[0] || {}).tags || []).slice(0, 60) + '）');
      }
      /* 与 keyword 对比：tag 是精确的，keyword 是模糊的。不该相等。 */
      const kwRes = await app.main({ path: '/api/listings?keyword=' + encodeURIComponent(topTag) + '&pageSize=50', method: 'GET', data: {} });
      const kwGot = (kwRes.data && kwRes.data.list) || [];
      if (kwGot.length >= got.length) ok('tag（' + got.length + ' 件）不多于 keyword（' + kwGot.length + ' 件）—— 精确筛选确实更严');
      else no('tag 结果比 keyword 还多（' + got.length + ' > ' + kwGot.length + '），tag 筛选逻辑有问题');
      /* 精确相等而非 includes：#换物 不该命中 #以物换物 这类超串 */
      const subTag = Object.keys(tagCount).find((t) => t !== topTag && t.indexOf(topTag) > -1);
      if (subTag) {
        const subRes = await app.main({ path: '/api/listings?tag=' + encodeURIComponent(subTag) + '&pageSize=50', method: 'GET', data: {} });
        const subGot = (subRes.data && subRes.data.list) || [];
        const exact = subGot.every((l) => (l.tags || []).indexOf(subTag) > -1);
        if (exact) ok('超串标签 #' + subTag + ' 的筛选也是精确的（没被 #' + topTag + ' 误命中）');
        else no('★ 超串标签 #' + subTag + ' 结果混入了不带它的商品（用了 includes 而非精确相等）');
      }
    }
  }

  if (/const tag = String\(q\.get\('tag'\) \|\| ''\)\.trim\(\)/.test(tradeJs)) ok('云函数解析 tag 参数');
  else no('云函数没解析 tag 参数');
  if (/indexOf\(tag\) > -1/.test(tradeJs)) ok('云函数用 indexOf 精确相等匹配（不是 includes）');
  else no('★ 云函数 tag 匹配不是精确相等');
  /* 本地镜像必须同口径，否则本机调接口与线上行为不一致 */
  if (/const tag = String\(q\.get\('tag'\) \|\| ''\)\.trim\(\)/.test(srvTradeJs) && /indexOf\(tag\) > -1/.test(srvTradeJs)) {
    ok('本地镜像 server 同口径支持 tag');
  } else no('本地镜像 server 没跟上 tag 筛选');

  Module._load = origLoad;
  console.log('\n' + (bad ? '❌ ' + bad + ' 项失败' : '✅ 首页推荐标签 → 带该标签的商品列表（不再是话题页）'));
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.log('运行失败：' + e.stack); process.exit(1); });
