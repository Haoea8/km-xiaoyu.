const __BASE = require('path').resolve(__dirname, '..');
/**
 * 取消订单不该再显示「等待买家付款」流程条。
 *
 * 真实问题（2026-11-30 用户真机反馈，附两张截图）：
 *   订单详情页顶上是绿色大字「已取消 / 订单已关闭」，
 *   下面「记录保障说明」卡片却挂着四步流程条，右上角标签写着「等待买家付款」。
 *   买到的、卖出的两个视角都能看到，用户直接问「已取消为什么会有那个等待买家付款」。
 *
 * 根因两层：
 *   ① 后端 /api/escrow/order/:id 的 escrowText 只按「付过款没有」三分支：
 *      付过 → 平台托管中 / 已完成 → 已放款 / 退款 → 已退款，
 *      **没有付过就一律「等待买家付款」**。取消订单恰好是「没付过款」，
 *      于是被套上了等付款的标签。
 *   ② 前端把这张卡片无条件渲染 —— 顶部状态头对取消态做了处理（stepIndex = -1），
 *      但下面这张担保卡没处理。
 *
 * 修法（两层都修，不只堵前端）：
 *   后端：closed = canceled / canceling → escrowStatus='canceled'、escrowText='交易未发生'
 *   前端：showEscrow 判定，取消/取消中/退款态整块不渲染流程条，
 *        换成「该订单已关闭，没有产生任何付款与交付」；
 *        「说明」与「申请平台介入」一并收掉 —— 取消的订单没有担保可言。
 *   云函数与本地镜像 server 同口径。
 *
 * 用法：node tools/test-order-canceled.js   （离线）
 */
const Module = require('module');
const fs = require('fs');

const ROOT = __BASE;
const FN = ROOT + '/cloudfunctions/campus';

let bad = 0;
const ok = (m) => console.log('  ✓ ' + m);
const no = (m) => { console.log('  ❌ ' + m); bad++; };

/* ---------- mock 云数据库 ---------- */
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
  console.log('=== A. 前端：取消态不渲染流程条 ===');
  const jsc = fs.readFileSync(ROOT + '/miniprogram/pages/order-detail/order-detail.js', 'utf8');
  const wxml = fs.readFileSync(ROOT + '/miniprogram/pages/order-detail/order-detail.wxml', 'utf8');

  if (/showEscrow:\s*\['canceled',\s*'canceling',\s*'refunded'\]\.indexOf\(o\.status\)\s*===\s*-1/.test(jsc)) {
    ok('★ showEscrow 覆盖 canceled / canceling / refunded 三种终态');
  } else no('★ 找不到 showEscrow 判定，或没覆盖全三种终态');
  if (/showEscrow:\s*true/.test(jsc)) ok('data 里有 showEscrow 默认值');
  else no('data 里缺 showEscrow 默认值（首帧会闪一下流程条）');

  const stepsBlock = (wxml.match(/<view class="esc-steps"[^>]*>/) || [])[0] || '';
  if (/wx:if="\{\{showEscrow\}\}"/.test(stepsBlock)) ok('★ 四步流程条受 showEscrow 控制');
  else no('★ 流程条没受 showEscrow 控制（取消订单仍会显示）');

  const statusBlock = (wxml.match(/<view[^>]*class="esc-status[^"]*"[^>]*>/) || [])[0] || '';
  if (/wx:if="\{\{showEscrow\}\}"/.test(statusBlock)) ok('★ 「等待买家付款」标签受 showEscrow 控制');
  else no('★ 状态标签没受 showEscrow 控制 —— 就是截图里那个矛盾');

  if (/class="esc-canceled"/.test(wxml) && /该订单已关闭/.test(wxml)) {
    ok('取消态有替代说明（该订单已关闭，没有产生任何付款与交付）');
  } else no('取消态没有替代说明，卡片会空一块');

  const moreBlock = (wxml.match(/<block wx:if="\{\{showEscrow\}\}">[\s\S]*?<\/block>/) || [])[0] || '';
  if (moreBlock && /toggleGuarantee/.test(moreBlock)) ok('「说明」展开受 showEscrow 控制');
  else no('「说明」没受 showEscrow 控制（取消订单还挂着担保承诺）');
  if (moreBlock && /onIntervene/.test(moreBlock)) ok('「申请平台介入」受 showEscrow 控制');
  else no('「申请平台介入」没受 showEscrow 控制（取消订单还让申请介入）');

  if (/记录金额|订单金额/.test(wxml) && /payText/.test(wxml)) ok('金额保留（取消订单仍显示金额）');
  else no('金额被一起弄没了');

  console.log('\n=== B. 样式：取消态用中性灰，不与已退款红混用 ===');
  const wxss = fs.readFileSync(ROOT + '/miniprogram/pages/order-detail/order-detail.wxss', 'utf8');
  if (/\.esc-status\.canceled\{/.test(wxss)) ok('.esc-status.canceled 有独立样式');
  else no('缺 .esc-status.canceled 样式');
  if (/\.esc-canceled\{/.test(wxss)) ok('.esc-canceled 有样式');
  else no('缺 .esc-canceled 样式');
  const lb = (wxss.match(/\{/g) || []).length;
  const rb = (wxss.match(/\}/g) || []).length;
  if (lb === rb) ok('wxss 括号配对（' + lb + ' 对）');
  else no('★ wxss 括号不配（' + lb + ' / ' + rb + '）—— 加样式时写坏了');

  console.log('\n=== C. 后端：取消订单文案必须是「交易未发生」 ===');
  const app = require(FN + '/index.js');
  for (let i = 0; i < 40; i++) {
    const r = await app.main({ path: '/api/_setup', method: 'POST', data: {} });
    if (r.data && r.data.done) break;
  }

  /* 造一个已取消订单，直接打接口 —— 演示库没有取消单，不能靠它。
     ⚠️ 必须走 db.insert()，不能直接往 mock 集合里塞：
       db 是「冷启动加载一次到内存镜像」的懒加载，之后所有读都是内存。
       绕开它直接写 mock 集合，接口根本读不到（第一次这么写就踩了，
       三个断言全返回 undefined）。 */
  const db = require(FN + '/db.js');
  await db.load();

  const buyer = { id: 900001, nickname: '取消测试买家', role: 'user' };
  db.insert('users', buyer);
  db.insert('listings', {
    id: 900010, sellerId: 900003, title: '取消测试商品', price: 800,
    zone: 'digital', tradeMode: 'sell', status: 'on', images: [], tags: [], desc: ''
  });

  const order = db.insert('orders', {
    id: 900002, orderNo: 'T900002', buyerId: buyer.id, sellerId: 900003,
    listingId: 900010, status: 'canceled', payAmount: 800, amount: 800,
    tradeMode: 'sell', tradeMethod: '校内面交', location: '学生宿舍区',
    createdAt: Date.now() - 3600e3,
    timeline: [
      { status: 'created', time: Date.now() - 3600e3, note: '买家下单' },
      { status: 'canceled', time: Date.now() - 3000e3, note: '买家取消订单' }
    ],
    snapshot: { title: '取消测试商品', price: 800, image: '', zone: 'digital', tradeMode: 'sell' }
  });

  /**
   * 拿 token：接口的身份是靠 ev.token → session 表校验的，
   * 直接往 ctx 里塞 user 是无效的（第一次这么写，三个断言全返回 401 空值）。
   * 走 /api/login 的 testUserId 分支拿一个真 token。
   */
  const login = await app.main({ path: '/api/login', method: 'POST', data: { testUserId: buyer.id } });
  const token = (login.data && login.data.token) || '';
  if (!token) { no('登录失败，拿不到 token：' + JSON.stringify(login).slice(0, 200)); Module._load = origLoad; process.exit(1); }
  ok('已用测试账号登录拿到 token');

  const res = await app.main({
    path: '/api/escrow/order/' + order.id, method: 'GET', data: {}, token: token
  });
  const body = res.data || {};
  console.log('    接口返回：escrowText = 「' + (body.escrowText || '(空)') + '」，escrowStatus = 「' + (body.escrowStatus || '(空)') + '」');
  if (body.escrowText === '交易未发生') ok('★ 已取消订单文案是「交易未发生」（不再是「等待买家付款」）');
  else if (body.escrowText === '等待买家付款') no('★ 后端仍返回「等待买家付款」—— 就是截图里那个问题');
  else no('文案不对：期望「交易未发生」，实际「' + body.escrowText + '」');
  if (body.escrowStatus === 'canceled') ok('escrowStatus 是 canceled（样式走中性灰）');
  else no('escrowStatus 不是 canceled，实际「' + body.escrowStatus + '」');

  /* 对照：正常待付款订单仍应是「等待买家付款」，别把正常态改坏 */
  const pendingOrder = db.insert('orders', Object.assign({}, order, {
    id: 900004, orderNo: 'T900004', status: 'pending',
    timeline: [{ status: 'created', time: Date.now() - 600e3 }]
  }));
  const res2 = await app.main({
    path: '/api/escrow/order/' + pendingOrder.id, method: 'GET', data: {}, token: token
  });
  const b2 = res2.data || {};
  if (b2.escrowText === '等待买家付款') ok('对照：正常待付款订单仍是「等待买家付款」（没改坏）');
  else no('★ 正常待付款订单文案被改坏了：「' + b2.escrowText + '」');

  /* 对照：已付款订单是「平台托管中」 */
  const paidOrder = db.insert('orders', Object.assign({}, order, {
    id: 900005, orderNo: 'T900005', status: 'paid',
    timeline: [{ status: 'created', time: Date.now() - 600e3 }, { status: 'paid', time: Date.now() - 300e3 }]
  }));
  const res3 = await app.main({
    path: '/api/escrow/order/' + paidOrder.id, method: 'GET', data: {}, token: token
  });
  if ((res3.data || {}).escrowText === '平台托管中') ok('对照：已付款订单仍是「平台托管中」');
  else no('★ 已付款订单文案被改坏：「' + (res3.data || {}).escrowText + '」');

  console.log('\n=== D. 云函数与本地镜像同口径 ===');
  const srv = fs.readFileSync(ROOT + '/server/src/routes/extend.js', 'utf8');
  if (/closed \? '交易未发生'/.test(srv)) ok('本地镜像 server 同口径（也是「交易未发生」）');
  else no('本地镜像 server 没跟上，本机调试会与线上不一致');

  Module._load = origLoad;
  console.log('\n' + (bad ? '❌ ' + bad + ' 项失败' : '✅ 取消订单不再显示「等待买家付款」，后端文案同步修正'));
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.log('运行失败：' + e.stack); process.exit(1); });
