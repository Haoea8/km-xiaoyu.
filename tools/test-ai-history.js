const __BASE = require('path').resolve(__dirname, '..');
/**
 * AI 客服必须能接上多轮上下文。
 *
 * 真实缺陷（2026-12-01 查代码发现）：
 *   events.js 调用时明明传了三个参数 ——
 *     ai.generateReply(user, String(userText || ''), conv)
 *   但 ai.js 的签名只有两个 ——
 *     async function generateReply(user, text)
 *   第三个参数 conv 被静默丢弃，llmReply / generateReplyAgent 构造 messages 时
 *   都只发「system + 当前这一句」，没有任何历史。
 *
 * 后果：用户问「这个多少钱」，紧接着追问「那有便宜点的吗」，
 *     模型完全不知道「那」指哪件商品，只能反问一遍。
 *     赛道评审里「AI 能力融合」要求「在业务流程中真实发挥作用」，
 *     一点开客服追一句就露。
 *
 * 修法：
 *   1) generateReply(user, text, conv) —— 收下第三个参数
 *   2) 新增 recentTurns(conv, me, currentText) 从 messages 表取最近 6 轮
 *   3) Agent 与单轮两条通道都把历史插在 system 之后、当前提问之前
 *   4) 云函数与本地镜像 server 同口径
 *
 * 本测试是**离线**的：mock 云数据库 + stub 掉 chatCompletion，
 * 直接断言「发给模型的 messages 数组长什么样」，不需要真 key。
 *
 * 用法：node tools/test-ai-history.js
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

/**
 * 往内存库灌一个会话 + 若干条消息。
 *
 * 必须走 db.ensure()（异步真正加载）而不是 db.load()：
 *   db.load() 是**同步读内存**，未加载时返回 defaults() 但不赋值给 data，
 *   之后 db.insert 会抛「db not loaded」。
 * 而且必须用 db.insert 而不是直接改 mock 集合：
 *   云函数 db 是内存镜像，load 之后所有读走内存，绕开它写 mock 集合读不到。
 */
async function seed({ convId, aiId, meId, msgs }) {
  const cdb = require(FN + '/db.js');
  await cdb.ensure();
  for (const m of msgs) {
    cdb.insert('messages', Object.assign({ convId }, m));
  }
  return { id: convId, members: [meId, aiId], lastMessage: '', lastTime: Date.now() };
}

(async () => {
  /* ---------- A. 静态：签名与调用链 ---------- */
  console.log('=== A. 静态检查：conv 参数一路传到底 ===');
  const cloudAi = fs.readFileSync(FN + '/ai.js', 'utf8');
  const localAi = fs.readFileSync(ROOT + '/server/src/ai.js', 'utf8');
  const cloudEv = fs.readFileSync(FN + '/events.js', 'utf8');
  const localWs = fs.readFileSync(ROOT + '/server/src/ws.js', 'utf8');

  if (/async function generateReply\(user, text, conv\)/.test(cloudAi)) ok('★ 云函数 generateReply 收下第三个参数 conv');
  else no('★ 云函数 generateReply 仍是两参签名 —— conv 会被丢弃');

  if (/async function generateReply\(user, text, conv\)/.test(localAi)) ok('★ 本地镜像 generateReply 收下 conv');
  else no('★ 本地镜像 generateReply 仍是两参签名');

  if (/generateReplyAgent\(user, text, \{[^}]*conv\s*[,}]/.test(cloudAi)) ok('★ 云函数 Agent 通道拿到 conv');
  else no('★ 云函数 Agent 通道没拿到 conv（Agent 是多轮的主要受害者）');

  if (/llmReply\(user, text, \{[^}]*conv\s*[,}]/.test(cloudAi)) ok('★ 云函数单轮通道拿到 conv');
  else no('★ 云函数单轮通道没拿到 conv');

  if (/generateReplyAgent\(user, text, \{[^}]*conv\s*[,}]/.test(localAi)) ok('本地镜像 Agent 通道拿到 conv');
  else no('本地镜像 Agent 通道没拿到 conv');
  if (/llmReply\(user, text, \{[^}]*conv\s*[,}]/.test(localAi)) ok('本地镜像单轮通道拿到 conv');
  else no('本地镜像单轮通道没拿到 conv');

  if (/generateReply\(user, String\(userText \|\| ''\), conv\)/.test(cloudEv)) ok('云函数 events.js 确实传了 conv（原本就传了，只是被丢）');
  else no('云函数 events.js 没传 conv');
  if (/generateReply\(user, String\(userText \|\| ''\), conv\)/.test(localWs)) ok('本地 ws.js 确实传了 conv');
  else no('本地 ws.js 没传 conv');

  /* ---------- B. 运行时：真实构造 messages ---------- */
  console.log('\n=== B. 运行时：recentTurns 真的取到历史 ===');
  const ai = require(FN + '/ai.js');
  const ME = 7, AI = 1, CONV = 500;

  /**
   * 会话 / 消息 id 一律用运行时唯一的数字。
   *
   * 云函数 db 在测试里是内存镜像（每次进程新起，天然干净），
   * 但 tools/ 下有些测试跑的是落盘的本地库，且本测试 F 段也读本地库。
   * 用固定 id 会让「第二次运行」读到上一次的数据，断言数量翻倍。
   */
  const UID = Date.now() % 1000000;

  // 一段真实的多轮：问耳机 → AI 答 → 追问便宜点的
  const conv = await seed({
    convId: CONV + UID, aiId: AI, meId: ME, msgs: [
      { id: UID * 10 + 1, senderId: ME, type: 'text', content: '有没有 200 以内的耳机', createdAt: 1000 },
      { id: UID * 10 + 2, senderId: AI, type: 'text', content: '有 3 件蓝牙耳机在 ¥89~¥158', createdAt: 2000 },
      { id: UID * 10 + 3, senderId: ME, type: 'text', content: '那有便宜点的吗', createdAt: 3000 }
    ]
  });
  const me = { id: ME, nickname: '测试同学' };

  if (typeof ai.recentTurns === 'function') ok('导出了 recentTurns');
  else no('没导出 recentTurns，无法单元验证');

  const turns = ai.recentTurns(conv, me, '那有便宜点的吗');
  if (Array.isArray(turns) && turns.length === 2) ok('★ 取到 2 条历史（问耳机 + AI 回答）');
  else no('★ 历史条数不对：' + (Array.isArray(turns) ? turns.length : typeof turns));

  if (turns[0] && turns[0].role === 'user' && /耳机/.test(turns[0].content)) ok('★ 第 1 条是用户问耳机');
  else no('★ 第 1 条不是用户提问');
  if (turns[1] && turns[1].role === 'assistant' && /蓝牙耳机/.test(turns[1].content)) ok('★ 第 2 条是 AI 回答');
  else no('★ 第 2 条不是 AI 回答');

  if (!turns.some((t) => t.content === '那有便宜点的吗')) ok('★ 当前这句被剔除（否则会连续两条 user，部分厂商直接 400）');
  else no('★ 当前提问没剔除 —— messages 里会出现两条一样的 user');

  if (turns[0] && turns[0].role === 'user') ok('★ 历史以 user 开头（首条是 assistant 会让模型误以为那是自己刚说的）');
  else no('★ 历史以 assistant 开头，模型容易跑偏');

  /* ---------- C. 边界：空会话 / 非文本 / 无 conv ---------- */
  console.log('\n=== C. 边界情况不炸 ===');
  const empty = ai.recentTurns({ id: 999, members: [ME, AI] }, me, '你好');
  if (Array.isArray(empty) && empty.length === 0) ok('空会话返回空数组');
  else no('空会话没返回空数组');

  if (Array.isArray(ai.recentTurns(null, me, 'x'))) ok('conv 为 null 不抛异常');
  else no('conv 为 null 时抛异常');
  if (Array.isArray(ai.recentTurns(conv, null, 'x'))) ok('user 为 null 不抛异常');
  else no('user 为 null 时抛异常');

  // 卡片 / 订单 / 系统消息不该进上下文
  const conv2 = await seed({
    convId: CONV + UID + 1, aiId: AI, meId: ME, msgs: [
      { id: UID * 10 + 11, senderId: ME, type: 'text', content: '在吗', createdAt: 1 },
      { id: UID * 10 + 12, senderId: AI, type: 'listings', content: '', card: [{ listingId: 3 }], createdAt: 2 },
      { id: UID * 10 + 13, senderId: AI, type: 'order', content: '订单已更新', card: { orderId: 9 }, createdAt: 3 },
      { id: UID * 10 + 14, senderId: ME, type: 'text', content: '好的', createdAt: 4 }
    ]
  });
  const t2 = ai.recentTurns(conv2, me, '好的');
  if (t2.length === 1 && t2[0].content === '在吗') ok('★ 只回带 text 消息，卡片/订单卡不进上下文');
  else no('★ 非文本消息混进了上下文（条数 ' + t2.length + '）');

  /* ---------- D. 截断：长会话不会撑爆 prompt ---------- */
  console.log('\n=== D. 长度受控 ===');
  const longMsgs = [];
  for (let i = 0; i < 40; i++) {
    longMsgs.push({ id: UID * 10 + 100 + i, senderId: i % 2 === 0 ? ME : AI, type: 'text', content: '第' + i + '句', createdAt: 100 + i });
  }
  const conv3 = await seed({ convId: CONV + UID + 2, aiId: AI, meId: ME, msgs: longMsgs });
  const t3 = ai.recentTurns(conv3, me, '第40句');
  if (t3.length <= ai.HISTORY_MAX_TURNS * 2) ok('★ 只回带最多 ' + ai.HISTORY_MAX_TURNS + ' 轮（实际 ' + t3.length + ' 条）');
  else no('★ 回带条数超出上限：' + t3.length);

  const huge = await seed({ convId: CONV + UID + 3, aiId: AI, meId: ME, msgs: [
    { id: UID * 10 + 200, senderId: ME, type: 'text', content: 'A'.repeat(500), createdAt: 1 }
  ] });
  const t4 = ai.recentTurns(huge, me, '');
  if (t4.length === 1 && t4[0].content.length <= ai.HISTORY_MAX_CHARS * 2) ok('单条超长被截断到 ' + t4[0].content.length + ' 字');
  else no('单条没截断，长度 ' + (t4[0] ? t4[0].content.length : 0));

  /* ---------- E. 端到端：messages 数组结构 ---------- */
  console.log('\n=== E. 端到端：插进 messages 的位置正确 ===');
  /**
   * 拦截点必须选在**真实网络出口**，不能在 exports 上 stub chatCompletion。
   *
   * 原因：llmReply 内部调用的是模块内的 `chatCompletion(...)` 标识符，
   * 不走 module.exports，覆盖 ai.chatCompletion 对模块内部无效。
   * 而 postJson 按 baseUrl 的协议选 http 或 https，两个都要拦（baseUrl 是 http:// 时
   * 只拦 https 会一个 payload 都抓不到，这里踩过一次）。
   */
  const https = require('https');
  const httpMod = require('http');
  const origHttps = https.request;
  const origHttp = httpMod.request;
  let captured = null;

  function fakeRequest(opts, cb) {
    return {
      on() { return this; },
      write(body) {
        try {
          const payload = JSON.parse(String(body));
          if (payload && Array.isArray(payload.messages)) captured = payload;
        } catch (e) { /* ignore */ }
      },
      end() {
        if (cb) cb({
          statusCode: 200,
          on(ev, fn) {
            if (ev === 'data') {
              fn(Buffer.from(JSON.stringify({
                choices: [{ message: { content: '好的，还有 ¥89 的那款' } }]
              }), 'utf8'));
            } else if (ev === 'end') {
              fn();
            }
            return this;
          }
        });
      },
      destroy() { },
      setHeader() { }
    };
  }
  https.request = fakeRequest;
  httpMod.request = fakeRequest;

  const assist = require(FN + '/ai-assist.js');
  const localCfg = assist.llmConfig;
  assist.llmConfig = () => ({ enabled: true, baseUrl: 'http://mock.local/v1', model: 'mock-model', source: 'env', apiKey: 'x' });

  try {
    await ai.llmReply(me, '那有便宜点的吗', { conv, timeoutMs: 1000, maxModels: 1 });
  } catch (e) { /* 允许内部异常，只看 payload */ }

  if (captured && Array.isArray(captured.messages)) {
    const ms = captured.messages;
    const roles = ms.map((m) => m.role);
    if (ms[0].role === 'system') ok('第 1 条是 system');
    else no('第 1 条不是 system');
    if (ms[ms.length - 1].role === 'user' && ms[ms.length - 1].content === '那有便宜点的吗') {
      ok('★ 最后一条是当前提问');
    } else no('★ 最后一条不是当前提问');
    if (roles.indexOf('assistant') > 0 && roles.lastIndexOf('assistant') < roles.length - 1) {
      ok('★ 历史 assistant 夹在 system 与当前提问之间');
    } else no('★ messages 里没有历史 assistant');
    const userCount = roles.filter((r) => r === 'user').length;
    if (userCount === 2) ok('★ 共 2 条 user（历史提问 + 当前提问），没有重复当前句');
    else no('★ user 条数是 ' + userCount + '（预期 2）');
  } else {
    no('★ 没捕获到发给模型的 payload');
  }

  // 传 null conv 时应退回老行为（只有 system + 当前这句）
  captured = null;
  try {
    await ai.llmReply(me, '你好', { conv: null, timeoutMs: 1000, maxModels: 1 });
  } catch (e) { /* ignore */ }
  if (captured && captured.messages.length === 2) ok('conv 传 null 时退回单条（只有 system + 当前）');
  else no('conv 传 null 时消息条数异常：' + (captured ? captured.messages.length : 'N/A'));

  https.request = origHttps;
  httpMod.request = origHttp;
  assist.llmConfig = localCfg;

  /* ---------- F. 本地镜像同口径 ---------- */
  console.log('\n=== F. 本地镜像与云函数同口径 ===');
  const localAiMod = require(ROOT + '/server/src/ai.js');
  if (typeof localAiMod.recentTurns === 'function') ok('本地镜像也导出了 recentTurns');
  else no('本地镜像没导出 recentTurns');

  /**
   * 两侧 db 是**两套独立内存**：云函数 cloudfunctions/campus/db.js、本地 server/src/db.js。
   * 上面对 conv 灌在云函数库里，本地库此时是空的，直接比会得到 0 条。
   * 所以这里给本地库灌同一批消息再比。
   *
   * ⚠️ 会话 id 必须**每次运行都不同**：
   *   - 复用 CONV：同一窗口混进两份相同内容，连续同角色被合并成「一句话两遍」
   *   - 固定 id：本地 db 是落盘持久化的（server/data/db.json），第二遍运行会把
   *     上一次灌的数据重新读到，越跑越多，测试变成不可重复（踩过）
   */
  const F_CONV = Date.now() % 100000000;
  const baseId = F_CONV * 10;
  const sdb = require(ROOT + '/server/src/db.js');
  sdb.load();
  for (const m of [
    { id: baseId + 1, senderId: ME, type: 'text', content: '有没有 200 以内的耳机', createdAt: 1000 },
    { id: baseId + 2, senderId: AI, type: 'text', content: '有 3 件蓝牙耳机在 ¥89~¥158', createdAt: 2000 },
    { id: baseId + 3, senderId: ME, type: 'text', content: '那有便宜点的吗', createdAt: 3000 }
  ]) {
    sdb.insert('messages', Object.assign({ convId: F_CONV }, m));
  }
  const fConv = { id: F_CONV, members: [ME, AI], lastMessage: '', lastTime: Date.now() };

  const lt = localAiMod.recentTurns(fConv, me, '那有便宜点的吗');
  // 云端这边用同样的内容灌一份，保证两边输入完全相同
  const cdb2 = require(FN + '/db.js');
  await cdb2.ensure();
  for (const m of [
    { id: baseId + 11, senderId: ME, type: 'text', content: '有没有 200 以内的耳机', createdAt: 1000 },
    { id: baseId + 12, senderId: AI, type: 'text', content: '有 3 件蓝牙耳机在 ¥89~¥158', createdAt: 2000 },
    { id: baseId + 13, senderId: ME, type: 'text', content: '那有便宜点的吗', createdAt: 3000 }
  ]) {
    cdb2.insert('messages', Object.assign({ convId: F_CONV }, m));
  }
  const ct = ai.recentTurns(fConv, me, '那有便宜点的吗');
  if (JSON.stringify(lt) === JSON.stringify(ct)) ok('★ 两侧 recentTurns 对同一输入输出完全一致（' + ct.length + ' 条）');
  else no('★ 两侧 recentTurns 输出不一致：云 ' + JSON.stringify(ct) + ' 本地 ' + JSON.stringify(lt));

  console.log(bad === 0
    ? '\n✅ AI 客服能接上多轮上下文了（追问不再丢指代）'
    : '\n❌ 有 ' + bad + ' 项没通过');
  process.exit(bad === 0 ? 0 : 1);
})();
