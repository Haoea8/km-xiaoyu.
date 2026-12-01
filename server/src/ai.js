'use strict';
/**
 * AI 客服智能体「小校助手」
 * 默认使用内置意图引擎（规则 + 商品检索 + 订单查询）；
 * 若在管理后台 / db.meta.config.ai 配置了大模型（OpenAI 兼容接口），
 * 将优先调用大模型，失败自动回落到内置引擎，保证演示不中断。
 */
const db = require('./db');

function listingCard(l) {
  return { listingId: l.id, title: l.title, image: l.images[0], price: l.price, priceUnit: l.priceUnit };
}

function searchListings(kw) {
  const k = String(kw || '').toLowerCase();
  if (!k) return [];
  /**
   * 排除「已被拍下 / 已售出」的商品：有人下过单（pending 起）就不该再被别人
   * 检索到，直到订单取消 / 退款成功释放。口径与 /api/listings 一致，拼团/服务豁免。
   * 不排的话，AI 客服会把别人刚拍下的东西继续推给下一个人。
   */
  const taken = require('./ai-assist').takenListingIds();
  const hits = db.find('listings', (l) => l.status === 'on' &&
    ((taken.size === 0) || l.tradeMode === 'group' || l.tradeMode === 'service' || !taken.has(Number(l.id))) && (
    String(l.title).toLowerCase().includes(k) ||
    String(l.desc || '').toLowerCase().includes(k) ||
    (l.tags || []).some((t) => String(t).toLowerCase().includes(k))
  ));
  return hits.sort((a, b) => a.price - b.price);
}

const QUICK = ['怎么发布闲置', '支付方式有哪些', '怎么拼单', '帮我找自行车', '联系人工客服'];

function orderAnswer(user) {
  if (!user) return { text: '登录后我就能帮你查订单啦～' };
  const orders = db.find('orders', (o) => o.buyerId === user.id || o.sellerId === user.id)
    .sort((a, b) => b.createdAt - a.createdAt).slice(0, 3);
  if (!orders.length) {
    return { text: '你还没有订单哦。看到心仪的物品，点进详情页「我要预约」就可以建记录了～', quickReplies: QUICK };
  }
  const STATUS = require('./const').ORDER_STATUS;
  const lines = orders.map((o, i) => {
    const role = o.buyerId === user.id ? '买家' : '卖家';
    return (i + 1) + '. 「' + o.snapshot.title + '」 ' + (STATUS[o.status] || o.status) + '（' + role + '身份）';
  });
  return {
    text: '你最近的订单：\n' + lines.join('\n') + '\n\n在「我的 → 我买到的 / 我卖出的」可以查看全部订单详情。',
    quickReplies: ['怎么申请退款', '支付方式有哪些']
  };
}

function rulesReply(user, text) {
  const t = String(text || '').trim();
  const lc = t.toLowerCase();

  // 订单查询
  if (/(订单|物流|发货|收货)/.test(t) && /(查|看|我的|哪|状态|在)/.test(t)) return orderAnswer(user);
  if (/^我的订单/.test(t)) return orderAnswer(user);

  // 商品检索
  const m = t.match(/(?:找|收|想要|有没有|求购|蹲|买)[一个一件个把套本台辆]?\s*([^\s，。！？!?、]{1,12})/) ||
    t.match(/([^\s，。！？!?、]{2,10})(?:还有吗|有人出吗|在哪买)/);
  if (m) {
    const kw = m[1].replace(/(的|吗|呢|啊|吧|了)$/g, '');
    if (kw && !/^(东西|闲置|商品)$/.test(kw)) {
      const hits = searchListings(kw);
      if (hits.length) {
        return {
          text: '帮你找到 ' + hits.length + ' 件和「' + kw + '」相关的在售商品，按价格从低到高排好了，点卡片可以直接看详情：',
          cards: hits.slice(0, 4).map(listingCard),
          quickReplies: ['怎么发布闲置', '支持校内面交吗', '怎么拼单']
        };
      }
      return {
        text: '暂时没搜到「' + kw + '」的在售商品。你可以换个关键词试试，或者点底部「+」发一条求购 / 求物，让同学们主动联系你～',
        quickReplies: ['怎么发布闲置', '平台有哪些专区']
      };
    }
  }

  // 支付
  if (/(支付|付款|付钱|余额|微信支付)/.test(t) && !/退款/.test(t)) {
    return {
      text: '预约后支持两种支付方式：\n1. 余额支付——充值后直接扣款，秒完成；\n2. 微信支付——本演示环境为模拟支付，正式上线可无缝切换真实微信支付。\n\n买家付款后钱款由平台托管，确认完成后才会结算给卖家，交易全程有保障。',
      quickReplies: ['怎么充值', '退款怎么处理', '怎么发布闲置']
    };
  }

  // 充值
  if (/充值/.test(t)) {
    return { text: '打开「我的 → 我的钱包」，点「充值」即可。演示环境充值即时到账，余额可用于全平台使用。', quickReplies: ['支付方式有哪些', '退款怎么处理'] };
  }

  // 退款
  if (/(退款|退货|退钱|不要了)/.test(t)) {
    return {
      text: '申请退款：进入「我的 → 我买到的」找到订单 → 点「申请退款」→ 卖家同意后钱款原路退回。\n\n· 卖家未发货：可直接取消订单，钱马上退回；\n· 已发货有争议：平台会介入协调。',
      quickReplies: ['订单在哪里查', '联系人工客服']
    };
  }

  // 发布
  if (/(发布|上架|出售|怎么卖|卖东西|挂)/.test(t)) {
    return {
      text: '发布很简单，四步搞定：\n1. 点底部中间的「+」按钮；\n2. 选择业务分区（二手闲置 / 拼单 / 租借 / 代拿代跑…）；\n3. 上传图片、填标题和价格、选好交易地点；\n4. 点发布，立刻出现在首页！\n\n小贴士：图片清晰 + 标题带关键词，更容易被搜到～',
      quickReplies: ['发布要收费吗', '支持哪些交易方式', '如何提高曝光']
    };
  }
  if (/发布要收费|要收费吗|手续费/.test(t)) {
    return { text: '发布闲置、拼单、租借等全部免费。只有交易成交后，平台收取极低的服务费用于保障交易安全（演示环境免收）。', quickReplies: ['支付方式有哪些'] };
  }

  // 拼单（用户可能说「拼团」或「拼单」，两种说法都要能命中）
  if (/拼[团单]/.test(t)) {
    return {
      text: '校园拼单玩法：\n· 在「拼单」分区挑选物品，点「参与拼单」；\n· 人数满员后统一交付；\n· 到截止时间未满员，不会产生任何费用，不用担心。\n\n你也可以发起拼单，人越多越划算！',
      quickReplies: ['怎么发布闲置', '退款怎么处理']
    };
  }

  // 租借
  if (/(租|出租|租借)/.test(t) && !/拼[团单]/.test(t)) {
    return { text: '物品租借专区支持按天计费：学士服、相机、乐器、球拍、自行车都能租。预约时确认租金，归还后押金原路退回。', quickReplies: ['押金怎么退', '怎么发布闲置'] };
  }

  // 以物换物
  if (/(换物|以物换物|交换)/.test(t)) {
    return { text: '以物换物：在换物专区找到心仪物品，点「发起换物」聊一聊，双方约定好就可以校内交换，平台免费撮合，不需要手续费～', quickReplies: QUICK };
  }

  // 代拿代跑
  if (/(代拿|代跑|跑腿|代取)/.test(t)) {
    return { text: '代拿代跑：快递、外卖、食堂带饭、大件搬运都可以预约，发布需求或直接预约同学的服务即可，费用当场结算，建议校内当面交易。', quickReplies: QUICK };
  }

  // 游戏账号
  if (/(游戏账号|账号交易)/.test(t)) {
    return { text: '游戏账号请优先选择标有「担保交易」的商品，按商品页提示的流程操作。切勿私下转账或脱离平台沟通，遇到可疑情况请立即举报。', quickReplies: ['被骗了怎么办', '支付方式有哪些'] };
  }

  // 举报 / 被骗
  if (/(举报|被骗|诈骗|骗子|投诉|骗了)/.test(t)) {
    return {
      text: '遇到可疑卖家请立即举报：商品详情页右上角「…」→「举报」，选择原因提交，管理员会尽快处理。\n\n如果已经被骗：保留所有聊天记录和转账凭证，在订单中发起退款申请，平台会介入；金额较大请第一时间报警。',
      quickReplies: ['怎么申请退款', '联系人工客服']
    };
  }

  // 面交
  if (/(面交|自提|哪里|地点)/.test(t) && !/哪个学校|什么学校/.test(t)) {
    return { text: '平台建议校内公共区域面交（图书馆、食堂门口、宿舍楼下等）。预约时可选择「校内面交 / 宿舍自提 / 校内配送」，约定好时间地点即可。', quickReplies: QUICK };
  }

  // 人工客服
  if (/(人工|真人客服|客服电话)/.test(t)) {
    return { text: '好的，已为你登记转接人工客服～工作时间 9:00-21:00。你也可以把问题说得更详细，我先帮你看看能否直接解决。', quickReplies: ['我的订单', '怎么申请退款'] };
  }

  // 平台介绍
  if (/(有什么功能|有哪些玩法|有什么|平台介绍|是什么|干什么|介绍一下)/.test(t)) {
    return {
      text: '科贸小鱼是咱校同学自己的生活服务平台，不止二手买卖，还有这些玩法：\n· 二手闲置：教材、数码、宿舍好物\n· 代拿代跑：快递外卖食堂带饭\n· 校园拼单：人多更省，未满员不产生费用\n· 物品租借：学士服、相机按天租\n· 以物换物：书换书、物换物\n· 失物招领 / 校园圈子：发帖互动\n· 游戏账号：担保交易更放心\n\n想了解哪个直接问我～',
      quickReplies: ['怎么发布闲置', '怎么拼单', '帮我找自行车']
    };
  }

  // 曝光
  if (/(曝光|没人看|看的人少)/.test(t)) {
    return { text: '提升曝光的小技巧：\n1. 图片拍清晰，首图放商品全貌；\n2. 标题带品类关键词（如「考研教材」「27 寸显示器」）；\n3. 价格参考同类商品，写「可小刀」更容易点击；\n4. 每天刷新一下（下架再上架）。', quickReplies: QUICK };
  }

  // 问候
  if (/^(你好|您好|hi|hello|在吗|在不在|嗨|哈喽)/i.test(lc)) {
    return { text: '你好呀～我是科贸小鱼的 AI 客服「小校助手」，发布、预约、支付、拼单的问题都可以问我，也可以直接说「帮我找 xx」试试智能找物！', quickReplies: QUICK };
  }
  if (/(谢谢|感谢|多谢|3q)/i.test(lc)) return { text: '不客气～祝你淘到心仪好物！有其他问题随时找我。', quickReplies: ['怎么发布闲置', '怎么拼单'] };

  // 兜底
  return {
    text: '这个问题我还在学习中～你可以试试问我：「怎么发布闲置」「支付方式有哪些」「怎么拼单」，或者直接说「帮我找自行车」让我帮你搜商品；输入「人工」可转接真人客服。',
    quickReplies: QUICK
  };
}

/** 大模型通道（可选）：配置后优先生效，失败回落内置引擎 */
/** 系统提示词（本地版为简版；云函数版是带实时数据的完整版） */
function systemOf(user) {
  return '你是大学生校园生活服务平台「科贸小鱼」的 AI 客服小校助手，语气亲切活泼，回答简洁实用。平台功能：二手闲置/代拿代跑/校园服务/拼单/物品租借/以物换物/失物招领/校园圈子/游戏账号注意事项。' +
    '订单状态对照（调用工具时严格按这个传参）：pending=待确认，paid=待交付，shipped=待完成，done=已完成。' +
    '涉及用户订单、商品详情、平台数据时必须调用工具查询，不要凭猜测回答。' +
    '交易流程原样照这个说：发布 → 买家拍下 → 买家付款（货款托管）→ 卖家当面交付 → 买家确认完成 → 货款到账；说「交付」不说「发货」，说「确认完成」不说「确认收货」，说「拍下」不说「下单」。' +
    '用户只说商品名、没说编号时，必须用 search_listings 按名称搜，禁止用 get_listing_detail 猜编号；工具返回「不存在」时先用 search_listings 复核一次，仍没有才如实说没找到。' +
    '用户昵称：' + (user ? user.nickname : '同学') + '。';
}

/* ---------- 模型候选链与调用封装 ---------- */

/**
 * 默认模型候选链。免费档会过载（实测 glm-4.7-flash 返回 1305）也会下线
 * （glm-4.5-flash 已公告路由到 4.7），所以不能把模型名绑死在一个值上。
 * 主模型失败依次换下一个，全部失败才回落单轮/规则。
 */
const DEFAULT_MODEL_CHAIN = ['glm-4-flash', 'glm-4.5-flash', 'glm-4.7-flash'];

function modelChain(cfg) {
  const out = [];
  const push = (m) => {
    const v = String(m == null ? '' : m).trim();
    if (v && out.indexOf(v) === -1) out.push(v);
  };
  push(cfg && cfg.model);
  const extra = (cfg && cfg.fallbacks) || [];
  (Array.isArray(extra) ? extra : []).forEach(push);
  DEFAULT_MODEL_CHAIN.forEach(push);
  return out;
}

function isGlmModel(m) { return /^glm/i.test(String(m || '')); }
function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 发一次 chat/completions，失败按「同模型重试一次 → 换下一个模型」降级 */
async function chatCompletion(cfg, url, base, timeoutMs, opts) {
  const o = opts || {};
  const models = modelChain(cfg).slice(0, o.maxModels || 2);
  const trace = [];
  let lastErr = null;

  for (let i = 0; i < models.length; i++) {
    if (o.deadline && Date.now() > o.deadline - 800) break;
    const model = models[i];
    const payload = Object.assign({}, base, { model });
    // 智谱 4.5/4.7 默认开思考模式，content 会是空的、只返回 reasoning_content
    if (isGlmModel(model)) payload.thinking = { type: 'disabled' };

    for (let attempt = 0; attempt < 2; attempt++) {
      if (o.deadline && Date.now() > o.deadline - 500) break;
      const t0 = Date.now();
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
          body: JSON.stringify(payload),
          signal: ac.signal
        });
        clearTimeout(timer);
        if (!res.ok) {
          const txt = await res.text().catch(() => '');
          const msg = 'HTTP ' + res.status + ' ' + String(txt).slice(0, 120);
          trace.push({ model, ms: Date.now() - t0, ok: false, err: msg.slice(0, 50) });
          lastErr = new Error(msg);
          if (/HTTP 429|HTTP 503|1305/.test(msg) && attempt === 0) { await sleepMs(1200); continue; }
          break;
        }
        const data = await res.json();
        trace.push({ model, ms: Date.now() - t0, ok: true });
        return { data, model, trace };
      } catch (e) {
        clearTimeout(timer);
        const msg = (e && e.name === 'AbortError') ? '请求超时' : (e && e.message ? e.message : '网络错误');
        trace.push({ model, ms: Date.now() - t0, ok: false, err: msg.slice(0, 50) });
        lastErr = e;
        if (/请求超时|ECONNRESET|fetch failed/.test(msg) && attempt === 0) { await sleepMs(1200); continue; }
        break;
      }
    }
  }
  const err = new Error('模型均不可用：' + trace.map((t) => t.model + (t.ok ? '✓' : '✗')).join(' '));
  err.trace = trace;
  err.cause = lastErr;
  throw err;
}

/**
 * 从会话里回带最近几轮对话（本地镜像版，逻辑与云函数 ai.js 完全一致）。
 *
 * 只取 text 消息、只回带最近 HISTORY_MAX_TURNS 轮、单条截断，
 * 并剔除本次提问（调用时已落库，不剔除会出现两条连续 user）。
 */
const HISTORY_MAX_TURNS = 6;
const HISTORY_MAX_CHARS = 120;

function recentTurns(conv, me, currentText) {
  if (!conv || conv.id == null || !me) return [];
  const members = Array.isArray(conv.members) ? conv.members : [];
  const aiId = members.find((x) => Number(x) !== Number(me.id));

  let list = [];
  try {
    list = db.find('messages', (m) => m && m.convId === conv.id) || [];
  } catch (e) { return []; }

  list = list.slice().sort((a, b) => (a.id || 0) - (b.id || 0));

  const rows = [];
  for (const m of list.slice(-(HISTORY_MAX_TURNS * 2 + 6))) {
    if (!m || m.type !== 'text') continue;
    const raw = String(m.content || '').trim();
    if (!raw) continue;
    const fromMe = Number(m.senderId) === Number(me.id);
    const fromAI = aiId != null && Number(m.senderId) === Number(aiId);
    if (!fromMe && !fromAI) continue;
    rows.push({ role: fromMe ? 'user' : 'assistant', text: raw });
  }

  const cur = String(currentText || '').trim();
  while (rows.length && cur && rows[rows.length - 1].role === 'user' &&
         rows[rows.length - 1].text === cur) {
    rows.pop();
  }

  const out = [];
  for (const r of rows.slice(-(HISTORY_MAX_TURNS * 2))) {
    const last = out[out.length - 1];
    if (last && last.role === r.role) {
      last.content = (last.content + '\n' + r.text).slice(0, HISTORY_MAX_CHARS * 2);
    } else {
      out.push({ role: r.role, content: r.text.slice(0, HISTORY_MAX_CHARS) });
    }
  }
  while (out.length && out[0].role === 'assistant') out.shift();
  return out;
}

async function llmReply(user, text, opts) {
  const o = opts || {};
  // 与环境变量优先的配置解析保持一致（见 ai-assist.llmConfig）
  const cfg = require('./ai-assist').llmConfig();
  if (!cfg.enabled) return null;

  try {
    // 超时与模型数由调用方控制（见 generateReply 的总预算）
    const { data } = await chatCompletion(cfg, cfg.baseUrl.replace(/\/$/, '') + '/chat/completions', {
      messages: [
        { role: 'system', content: systemOf(user) },
        ...recentTurns(o.conv, user, text),
        { role: 'user', content: text }
      ],
      temperature: 0.7,
      max_tokens: 500
    }, o.timeoutMs || 6000, { maxModels: o.maxModels || 2, deadline: o.deadline });

    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    return content ? { text: String(content).trim(), quickReplies: QUICK } : null;
  } catch (e) { return null; }
}

/** Agent 通道开关：后台「系统设置 → AI」勾选后才为 true */
function agentEnabled() {
  try {
    const m = db.load();
    const ai = (m && m.meta && m.meta.config && m.meta.config.ai) || {};
    // 默认开启（与云函数版一致）：三层降级已保证最坏情况回落规则引擎
    return ai.agentEnabled !== false;
  } catch (e) { return false; }
}

/**
 * Agent 的硬约束：主控是时间预算，轮数只作兜底上限。
 * 2 轮可能 12 秒、4 轮可能 5 秒，用轮数当指标会误判。
 */
const AGENT_MAX_ROUNDS = 5;
const AGENT_BUDGET_MS = 8000;
const AGENT_TIMEOUT = 8000;
const AGENT_TOOL_TIMEOUT = 2500;

/**
 * 意图明确的订单类提问 → 强制指定工具。
 * tool_choice:'auto' 允许模型「选择不调」，实测同一句话重复问偶尔会跳过工具；
 * 命中特征词时改成 tool_choice:{type:'function'}，成功率从「大概率」变「必然」。
 */
function guessToolIntent(text) {
  const t = String(text || '');
  if (/怎么(查|看|找)|在哪(查|看)/.test(t) && /订单/.test(t)) return null;

  // 明确提到商品编号 → 直接查详情（批测里「编号 45 的东西是什么」是唯一未命中项：
  // 模型把它当成泛泛找东西，去了 search_listings 甚至不调工具）。
  // 只在「编号/商品/第 N 号」这种明确句式下触发，「200 以内的耳机」不会误判。
  const num = t.match(/(?:编号|商品|货号)\s*(\d{1,6})/) || t.match(/第\s*(\d{1,6})\s*号/) || t.match(/(\d{1,6})\s*号(?:商品|物品|链接)/);
  if (num && Number(num[1]) > 0) return { name: 'get_listing_detail', args: { listingId: Number(num[1]) } };

  const orderish = /(我的订单|我买|我卖|我拍的|我出的|卖出去|几笔|到哪了|待交付|待确认|待完成|有人拍|拍我的|确认了|催一下)/;
  if (!orderish.test(t)) return null;

  let role = 'all';
  if (/(我卖|我出的|卖出去|有人拍|拍我的)/.test(t)) role = 'seller';
  else if (/(我买|我拍的|买的东西|我付的)/.test(t)) role = 'buyer';

  let status = 'all';
  if (/待交付/.test(t)) status = 'paid';
  else if (/待确认/.test(t)) status = 'pending';
  else if (/待完成/.test(t)) status = 'shipped';
  else if (/(已完成|确认了|完成了)/.test(t)) status = 'done';

  return { name: 'get_my_orders', args: { role, status } };
}

/**
 * Agent 通道（本地镜像版）：模型自己决定调哪个工具。
 * 与云函数版逻辑一致，只是传输用 fetch、提示词用简版。
 */
async function generateReplyAgent(user, text, opts) {
  const cfg = require('./ai-assist').llmConfig();
  if (!cfg.enabled) return null;

  const tools = require('./ai-tools');
  const messages = [
    { role: 'system', content: systemOf(user) },
    ...recentTurns(opts && opts.conv, user, text),
    { role: 'user', content: String(text || '') }
  ];
  const url = cfg.baseUrl.replace(/\/$/, '') + '/chat/completions';

  const started = Date.now();
  // 调用方可以给更紧的 deadline（总预算控制），没给就用默认 8 秒
  const deadline = (opts && opts.deadline) || (started + AGENT_BUDGET_MS);
  const stat = { rounds: 0, modelMs: 0, toolMs: 0, model: '', tools: [], toolErrors: [] };

  // 工具查到的商品 → 回复下方卡片（与云函数端一致，避免两边行为不一致）
  const picked = [];
  const onHits = (hits) => { if (Array.isArray(hits)) picked.push.apply(picked, hits); };

  /**
   * 意图明确时先执行一次工具，把真实结果直接喂给模型。
   * 实测智谱的 tool_choice 只是建议，「编号 45 的东西是什么」会被无视，
   * 预执行保证数据一定查到，通常也只要 1 次模型请求。
   */
  const intent = guessToolIntent(text);
  if (intent) {
    const pt = Date.now();
    const result = await tools.runTool(intent.name, intent.args, user, onHits);
    stat.toolMs += Date.now() - pt;
    stat.tools.push(intent.name);
    if (result && result.error) {
      stat.toolErrors.push(intent.name + ': ' + String(result.error).slice(0, 60));
    }
    messages.push({
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'call_pre',
        type: 'function',
        function: { name: intent.name, arguments: JSON.stringify(intent.args) }
      }]
    });
    messages.push({ role: 'tool', tool_call_id: 'call_pre', content: JSON.stringify(result) });
  }

  let round = 0;
  while (round < AGENT_MAX_ROUNDS) {
    const left = deadline - Date.now();
    if (left < 1800) break;

    round++;
    const last = (deadline - Date.now()) < 3500 || round === AGENT_MAX_ROUNDS;
    const payload = { messages, temperature: 0.7, max_tokens: 500 };
    if (!last) {
      payload.tools = tools.TOOLS;
      payload.tool_choice = 'auto';
    }

    let r;
    const t0 = Date.now();
    try {
      r = await chatCompletion(cfg, url, payload, Math.min(AGENT_TIMEOUT, left), { maxModels: 2, deadline });
    } catch (e) {
      stat.total = Date.now() - started;
      console.log('[ai-agent]', JSON.stringify({ ok: false, reason: 'model', ...stat }));
      return null;
    }
    stat.modelMs += Date.now() - t0;
    stat.model = r.model || stat.model;

    const msg = r.data && r.data.choices && r.data.choices[0] && r.data.choices[0].message;
    if (!msg) return null;

    const calls = msg.tool_calls || [];
    if (!calls.length) {
      if (!msg.content) return null;
      stat.rounds = round;
      stat.total = Date.now() - started;
      console.log('[ai-agent]', JSON.stringify({ ok: true, ...stat }));
      const seen = {};
      const cards = [];
      picked.forEach((l) => {
        if (!l || l.id == null || seen[l.id]) return;
        if (l.status && l.status !== 'on') return;
        if (!Array.isArray(l.images) || !l.images[0]) return;
        seen[l.id] = 1;
        cards.push(listingCard(l));
      });
      return {
        text: String(msg.content).trim(), quickReplies: QUICK, via: 'agent',
        cards: cards.slice(0, 4),
        rounds: round, model: stat.model, tools: stat.tools, toolErrors: stat.toolErrors
      };
    }

    messages.push({ role: 'assistant', content: msg.content || '', tool_calls: calls });
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i];
      let args = {};
      try { args = JSON.parse((c.function && c.function.arguments) || '{}'); } catch (e) { args = {}; }
      const name = (c.function && c.function.name) || '';

      const tt = Date.now();
      const result = await Promise.race([
        tools.runTool(name, args, user, onHits),
        new Promise((res) => setTimeout(() => res({ error: '查询超时，请用已有信息作答，不要重复调用' }), AGENT_TOOL_TIMEOUT))
      ]);
      stat.toolMs += Date.now() - tt;
      stat.tools.push(name);
      if (result && result.error) stat.toolErrors.push(name + ': ' + String(result.error).slice(0, 60));

      messages.push({
        role: 'tool',
        tool_call_id: c.id || ('call_' + round + '_' + i),
        content: JSON.stringify(result)
      });
    }
  }

  stat.rounds = round;
  stat.total = Date.now() - started;
  console.log('[ai-agent]', JSON.stringify({ ok: false, reason: 'exhausted', ...stat }));
  return null;
}

/**
 * 生成回复：Agent（模型自己查）→ 单轮 → 规则引擎。
 * 任何一步失败都往下落，保证永远有回复。
 */
async function generateReply(user, text, conv) {
  // 一次问答总预算 15 秒：Agent 9 秒 + 单轮 6 秒（只试 1 个模型）。
  // 超了就回落规则引擎——宁可答得朴素，也不要让用户等 30 秒。
  const started = Date.now();
  let r = null;
  if (agentEnabled()) {
    try { r = await generateReplyAgent(user, text, { deadline: started + 9000, conv }); } catch (e) { r = null; }
  }
  if (!r || !r.text) {
    // conv 往下传：多轮追问能接上上文的前提（与云函数版一致）
    r = await llmReply(user, text, { deadline: started + 15000, timeoutMs: 5000, maxModels: 1, conv });
  }
  if (r && r.text) return r;
  return rulesReply(user, text);
}

module.exports = {
  generateReply, generateReplyAgent, agentEnabled, rulesReply, llmReply,
  chatCompletion, modelChain, guessToolIntent, searchListings, listingCard,
  recentTurns, HISTORY_MAX_TURNS, HISTORY_MAX_CHARS
};
