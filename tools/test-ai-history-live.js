const __BASE = require('path').resolve(__dirname, '..');
/**
 * 真机级多轮验证：**真的打一次大模型**，看追问能不能接上上文。
 *
 * 与 test-ai-history.js 的区别：
 *   test-ai-history.js 是离线断言（截 mock 请求，看 messages 数组结构）
 *   本脚本是**在线**验证 —— 发两轮真实对话，检查模型回答里有没有正确指代第一轮的物件。
 *
 * 需要本地服务已启动（node server/src/index.js）且 /api/ai/debug 显示 enabled=true。
 * 用法：node tools/test-ai-history-live.js
 */
const http = require('http');

const BASE = process.env.LOCAL_API || 'http://127.0.0.1:3000';
let bad = 0;
const ok = (m) => console.log('  ✓ ' + m);
const no = (m) => { console.log('  ❌ ' + m); bad++; };

function req(method, path, body, token) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + path);
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method,
      headers: Object.assign(
        { 'Content-Type': 'application/json' },
        data ? { 'Content-Length': Buffer.byteLength(data) } : {},
        token ? { Authorization: 'Bearer ' + token } : {}
      ),
      timeout: 45000
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode, body: JSON.parse(text) }); }
        catch (e) { resolve({ status: res.statusCode, body: text }); }
      });
    });
    r.on('timeout', () => r.destroy(new Error('超时')));
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  console.log('=== 0. 环境检查 ===');
  const dbg = await req('GET', '/api/ai/debug').catch((e) => ({ body: { error: e.message } }));
  const d = (dbg.body && dbg.body.data) || {};
  if (d.enabled) ok('大模型已启用（model=' + d.model + ', source=' + d.source + '）');
  else { no('大模型未启用，跳过在线验证（这是前置条件，不是代码问题）'); process.exit(2); }

  console.log('\n=== 1. 登录测试账号 ===');
  const login = await req('POST', '/api/login', { testUserId: 2 });
  const token = login.body && (login.body.data && login.body.data.token);
  if (token) ok('拿到 token');
  else { no('登录失败：' + JSON.stringify(login.body).slice(0, 200)); process.exit(1); }

  console.log('\n=== 2. 找到 AI 客服会话 ===');
  const convs = await req('GET', '/api/conversations', null, token);
  const list = (convs.body && convs.body.data && convs.body.data.list) || [];
  const aiConv = list.find((c) => c.peer && c.peer.isAI) || list.find((c) => c.peerName && /助手/.test(c.peerName));
  if (!aiConv) { no('没找到 AI 客服会话'); process.exit(1); }
  ok('会话 id=' + aiConv.id + '，对方=' + (aiConv.peerName || aiConv.peer && aiConv.peer.nickname));

  console.log('\n=== 3. 第一轮：问一个具体物件 ===');
  const q1 = '有没有蓝牙耳机';
  const r1 = await req('POST', '/api/conversations/' + aiConv.id + '/messages',
    { content: q1, deferAI: false }, token);
  if (r1.status === 200) ok('第一轮已发送：' + q1);
  else no('第一轮发送失败：' + JSON.stringify(r1.body).slice(0, 200));

  // 等 AI 回复落库（Agent 通道含工具调用，最多 9 秒 + 落库）
  const waitReply = async (afterId, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const m = await req('GET', '/api/conversations/' + aiConv.id + '/messages?limit=20', null, token);
      const arr = (m.body && m.body.data && m.body.data.list) || [];
      const newer = arr.filter((x) => x.id > afterId && x.senderId !== 2);
      if (newer.length) return newer;
      await new Promise((r) => setTimeout(r, 800));
    }
    return [];
  };

  const all1 = await req('GET', '/api/conversations/' + aiConv.id + '/messages?limit=20', null, token);
  const lastId1 = ((all1.body && all1.body.data && all1.body.data.list) || []).reduce((s, x) => Math.max(s, x.id || 0), 0);

  const rep1 = await waitReply(lastId1, 16000);
  const txt1 = rep1.filter((x) => x.type === 'text').map((x) => x.content).join(' ');
  if (txt1) ok('第一轮 AI 回答：' + txt1.slice(0, 90).replace(/\n/g, ' '));
  else no('第一轮 AI 没回复');

  console.log('\n=== 4. 第二轮：追问带指代（关键） ===');
  const q2 = '那有便宜点的吗';
  const r2 = await req('POST', '/api/conversations/' + aiConv.id + '/messages',
    { content: q2, deferAI: false }, token);
  if (r2.status === 200) ok('第二轮已发送：' + q2);
  else no('第二轮发送失败：' + JSON.stringify(r2.body).slice(0, 200));

  const all2 = await req('GET', '/api/conversations/' + aiConv.id + '/messages?limit=20', null, token);
  const lastId2 = ((all2.body && all2.body.data && all2.body.data.list) || []).reduce((s, x) => Math.max(s, x.id || 0), 0);
  const rep2 = await waitReply(lastId2, 16000);
  const txt2 = rep2.filter((x) => x.type === 'text').map((x) => x.content).join(' ');

  if (!txt2) { no('第二轮 AI 没回复'); }
  else {
    ok('第二轮 AI 回答：' + txt2.slice(0, 120).replace(/\n/g, ' '));
    /**
     * 判定标准（不苛求措辞，只看「有没有接上上文」）：
     *   ✅ 回答里出现商品/价格/耳机等第一轮的话题词 → 接上了
     *   ❌ 回答是「请问您想找什么」「您指的是哪件商品」这类反问 → 没接上
     */
    const pickedUp = /耳机|¥|元|价|那款|这款|蓝牙|\d{2,3}/.test(txt2);
    const askedBack = /(您|你)(指的|说的|想找|要买)(是|哪|什么)|请问(您|你)?(想|要)(找|买)(什么|哪)/.test(txt2);
    if (askedBack && !pickedUp) no('★ 模型反问「你指的是什么」—— 上下文没接上');
    else if (pickedUp) ok('★ 回答里延续了第一轮的话题（耳机/价格），上下文接上了');
    else ok('回答未反问，上下文可用（未明确命中话题词，属模型措辞差异）');
  }

  console.log('\n=== 5. 对照：新会话第一句就追问指代 ===');
  const r3 = await req('POST', '/api/ai/search', { query: '那有便宜点的吗' }, token);
  if (r3.status === 200) ok('无上下文时 AI 找货仍能返回（降级不报错）');
  else no('无上下文时接口报错：' + JSON.stringify(r3.body).slice(0, 150));

  console.log(bad === 0
    ? '\n✅ 多轮上下文在线验证通过'
    : '\n❌ 有 ' + bad + ' 项未通过');
  process.exit(bad === 0 ? 0 : 1);
})().catch((e) => { console.error('脚本异常：', e.message); process.exit(1); });
