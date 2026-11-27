'use strict';
/**
 * AI 工具层：把「查数据」从 system prompt 里搬出来，改由模型自己决定调哪个。
 *
 * 为什么要有这一层
 * ----------------
 * 原来 buildSystemPrompt 在提问**之前**就把数据查好塞进提示词：
 *   「该用户共有 3 笔订单，其中进行中 1 笔。」
 * 模型只能拿到这句摘要，回答也只能是「你有 1 笔订单在进行中，去订单页看看」。
 *
 * 有了工具层之后：
 *   用户问「我买的书到哪了」
 *     → 模型判断该调 get_my_orders
 *     → 拿到「《高等数学》教材 / 待交付 / 卖家张同学 / 昨天」
 *     → 再组织语言回答
 *
 * 差别不是「答得好不好」，是「能不能查」。
 *
 * 设计约束
 * --------
 * 1. 每个工具自己 try/catch，失败返回 { error } 而不是抛异常 —— 抛异常会中断
 *    整个对话循环，模型再也拿不到机会换个工具重试。
 * 2. 返回值必须精简：只带模型组织语言需要的字段，描述截断到 40 字。
 *    把整条订单原样丢回去，等于把 prompt 撑爆、还容易让模型抄字段名。
 * 3. 参数一律做 schema 校验。实测低配模型会把 listingId 传成 "一号"、
 *    把 budgetMax 传成 "200元"，校验不过就直接回错误让它重试。
 * 4. 数据一律走「直查数据库」而不是内存镜像：云函数多实例，内存镜像是冷启动
 *    快照，会把别的实例已经下架的东西当成在售推出去。
 */
const db = require('./db');
const { ORDER_STATUS } = require('./const');

/** 单次最多回给模型多少条订单 */
const MAX_ORDERS = 8;
/** 描述截断长度 */
const MAX_DESC = 40;

const LISTING_STATUS = {
  on: '在售',
  sold: '已售出',
  off: '已下架',
  pending: '已被拍下',
  ongoing: '进行中'
};

/** 模型可调用的工具定义（OpenAI tools 格式，智谱兼容） */
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_my_orders',
      description:
        '查询当前登录用户的订单记录（我买到的 / 我卖出的）。' +
        '当用户问「我的订单」「我买的东西到哪了」「有人拍我的东西吗」' +
        '「我要不要确认」「这笔什么时候能完成」这类涉及**自己的订单状态**的问题时必须调用。' +
        '不要凭空猜测订单内容。',
      parameters: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            enum: ['buyer', 'seller', 'all'],
            description: 'buyer=我买到的，seller=我卖出的，all=全部。默认 all'
          },
          status: {
            type: 'string',
            enum: ['pending', 'paid', 'shipped', 'done', 'canceled', 'refunding', 'refunded', 'all'],
            description: '按状态过滤。pending=待确认，paid=待交付，shipped=待完成，done=已完成。默认 all'
          }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_listing_detail',
      description:
        '按商品 ID 查询一件商品的详情：标题、价格、成色、所属分区、当前是否还在售、卖家昵称。' +
        '当用户提到某个具体商品、或需要确认「这件还在吗」时调用。' +
        '如果用户只是泛泛地找东西（没给 ID），先用 search_listings 的语义检索结果，不要猜 ID。',
      parameters: {
        type: 'object',
        properties: {
          listingId: {
            type: 'integer',
            description: '商品的数字 ID。必须是正整数，不能带单位或引号'
          }
        },
        required: ['listingId']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_listings',
      description:
        '按关键词在售商品里检索（标题、描述、标签模糊匹配，按价格从低到高）。' +
        '当用户说「帮我找自行车」「有没有 200 以内的显示器」「谁在卖考研资料」时调用。' +
        '用户给了预算上限就传 budgetMax，单位是元。',
      parameters: {
        type: 'object',
        properties: {
          keyword: {
            type: 'string',
            description: '搜索关键词，2-10 个字，只要核心名词（如「自行车」「显示器」），不要带「帮我找」这类动词'
          },
          budgetMax: {
            type: 'number',
            description: '预算上限，单位元。用户没说就不传'
          }
        },
        required: ['keyword']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_platform_stats',
      description:
        '查询平台整体概况：在售商品数、分区分布、注册用户数、累计订单数。' +
        '当用户问「平台有多少东西」「哪个分区东西多」「有多少人用」时调用。' +
        '不涉及某个具体用户，不要用来回答「我的」问题。',
      parameters: { type: 'object', properties: {}, required: [] }
    }
  }
];

const TOOL_NAMES = TOOLS.map((t) => t.function.name);

/** 时间戳 → 「11-25 14:30」（固定 UTC+8，云函数默认时区不一定对） */
function fmtTime(ts) {
  const n = Number(ts);
  if (!n) return '';
  const d = new Date(n + 8 * 3600 * 1000);
  const p = (x) => (x < 10 ? '0' + x : '' + x);
  return (d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' +
    p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
}

/** 分 → 「¥780」/「¥7.8」 */
function yuan(fen) {
  const n = Number(fen) || 0;
  const v = n / 100;
  return v % 1 === 0 ? String(v) : v.toFixed(2);
}

function clip(s, n) {
  const t = String(s == null ? '' : s);
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** 取用户昵称（查不到就返回「同学」，绝不让模型自己编名字） */
async function nickOf(uid) {
  try {
    const r = await db.findByIdWithFallback('users', uid);
    const u = r && r.doc;
    if (u && u.nickname) return String(u.nickname);
  } catch (e) { /* 忽略 */ }
  return '同学';
}

/** 补齐内存镜像里没有的订单（多实例下别的实例刚写的单，本实例内存里没有） */
async function fetchOrdersBy(uid, field) {
  const out = [];
  const seen = new Set();
  try {
    const list = await db.fetchByField('orders', field, uid, 200);
    (list || []).forEach((o) => {
      if (o && !seen.has(o.id)) { seen.add(o.id); out.push(o); }
    });
  } catch (e) { /* 直查失败再退回内存 */ }
  try {
    db.find('orders', (o) => o && o[field] === uid).forEach((o) => {
      if (o && !seen.has(o.id)) { seen.add(o.id); out.push(o); }
    });
  } catch (e) { /* 忽略 */ }
  return out;
}

/**
 * 工具 1：查我的订单
 * 返回 { total, ongoing, orders: [...] }，最多 8 条。
 */
async function getMyOrders(user, args) {
  if (!user || !user.id) return { error: '用户未登录，无法查询订单' };
  const a = args || {};
  const role = ['buyer', 'seller', 'all'].indexOf(String(a.role || 'all')) > -1
    ? String(a.role || 'all') : 'all';
  const status = a.status ? String(a.status) : 'all';

  const buyerList = role === 'seller' ? [] : await fetchOrdersBy(user.id, 'buyerId');
  const sellerList = role === 'buyer' ? [] : await fetchOrdersBy(user.id, 'sellerId');

  const merged = [];
  const seen = new Set();
  buyerList.forEach((o) => {
    if (!seen.has(o.id)) { seen.add(o.id); merged.push({ o, myRole: 'buyer' }); }
  });
  sellerList.forEach((o) => {
    if (!seen.has(o.id)) { seen.add(o.id); merged.push({ o, myRole: 'seller' }); }
  });

  if (status !== 'all') {
    const keep = merged.filter((x) => x.o.status === status);
    merged.length = 0;
    keep.forEach((x) => merged.push(x));
  }

  merged.sort((x, y) => (y.o.createdAt || 0) - (x.o.createdAt || 0));

  const ongoingStatus = ['pending', 'paid', 'shipped', 'refunding'];
  const ongoing = merged.filter((x) => ongoingStatus.indexOf(x.o.status) > -1).length;

  const orders = [];
  for (const item of merged.slice(0, MAX_ORDERS)) {
    const o = item.o;
    const snap = o.snapshot || {};
    const peerId = item.myRole === 'buyer' ? o.sellerId : o.buyerId;
    orders.push({
      orderNo: o.orderNo || String(o.id),
      title: snap.title || '（无标题）',
      status: o.status,
      statusText: ORDER_STATUS[o.status] || o.status,
      myRole: item.myRole === 'buyer' ? '我买的' : '我卖的',
      peer: await nickOf(peerId),
      amount: yuan(o.payAmount || o.amount),
      createdAt: fmtTime(o.createdAt)
    });
  }

  return {
    total: merged.length,
    ongoing,
    returned: orders.length,
    orders
  };
}

/**
 * 工具 2：查商品详情
 */
async function getListingDetail(user, args) {
  const raw = args || {};
  const id = Number(raw.listingId);
  if (!id || !isFinite(id) || id <= 0 || Math.floor(id) !== id) {
    return { error: 'listingId 必须是正整数，收到的值是「' + String(raw.listingId) + '」' };
  }

  let doc = null;
  try {
    const r = await db.findByIdWithFallback('listings', id);
    doc = r && r.doc;
  } catch (e) { /* 忽略 */ }
  if (!doc) {
    try { doc = db.findById('listings', id); } catch (e) { /* 忽略 */ }
  }
  if (!doc) {
    /**
     * 真机事故：问「吉他还在卖吗」，模型给这里编了个 123456，然后把
     * 「商品 123456 不存在」原样转述给用户——听上去查过了，其实没查。
     * hint 是给模型的纠正指令，让它下一步换检索工具，而不是直接把失败甩给用户。
     */
    return {
      error: '商品 ' + id + ' 不存在或已被删除',
      hint: '这个编号可能不是用户给的（不要猜编号）。如果用户只说了商品名，请改用 search_listings 按名称搜索后再回答'
    };
  }

  return {
    listingId: doc.id,
    title: doc.title || '',
    price: yuan(doc.price),
    priceUnit: doc.priceUnit || '件',
    zone: doc.zone,
    tradeMode: doc.tradeMode,
    condition: doc.condition || '',
    status: doc.status,
    statusText: LISTING_STATUS[doc.status] || doc.status,
    seller: await nickOf(doc.sellerId),
    desc: clip(doc.desc, MAX_DESC),
    imageCount: Array.isArray(doc.images) ? doc.images.length : 0
  };
}

/**
 * 工具 3：按关键词搜在售商品
 *
 * 检索直接复用 ai.js 的 searchListings（它有「已被拍下就排除」的口径），
 * 所以这里用**函数内 require** 规避 ai.js ↔ ai-tools.js 的循环依赖：
 * ai.js 是在函数体内 require 本文件的，模块加载期不会互相锁死。
 */
async function searchListingTool(user, args, onHits) {
  const a = args || {};
  const kw = String(a.keyword == null ? '' : a.keyword).trim();
  if (!kw || kw.length > 20) {
    return { error: 'keyword 必须是 1-20 个字的字符串，收到「' + kw + '」' };
  }
  let budget = null;
  if (a.budgetMax != null && a.budgetMax !== '') {
    const n = Number(a.budgetMax);
    // 模型会把 "200元" 原样传进来，Number() 得 NaN，直接拒而不是当 0 处理
    if (!isFinite(n) || n <= 0) {
      return { error: 'budgetMax 必须是大于 0 的数字（单位元），收到「' + String(a.budgetMax) + '」' };
    }
    budget = n; // 元
  }

  let hits = [];
  try {
    hits = await require('./ai').searchListings(kw);
  } catch (e) {
    /**
     * 数据未就绪（db 还没 ensure）不该让模型收到「工具坏了」——它可能因此改用猜测。
     * 返回空结果 + note，模型会照实说「暂时没查到」，不会编商品。
     */
    return {
      keyword: kw, budgetMax: budget, matched: 0, returned: 0, listings: [],
      note: '数据暂未就绪：' + (e && e.message ? e.message : '未知错误')
    };
  }
  /**
   * 只留在售、有图的真商品。
   *
   * - zone=lost 是失物招领：「寻物 | 操场丢失黑色耳机 ¥0」标题含「耳机」，
   *   价格 0 又天然满足「200 以内」，会被排在真商品前面当推荐。
   * - 没图的商品在聊天卡片里渲染成空白块（前端 image 没有占位兜底），
   *   模型却在文字里照样数进去 → 出现「找到 3 个」但只有 2 张卡片的对不上。
   *   真机还表现为同款商品被报两遍（两个卖家挂同款，其中一个没传图）。
   */
  hits = hits.filter((l) => l && l.zone !== 'lost' && Array.isArray(l.images) && l.images[0]);
  const all = hits.length;
  if (budget != null) hits = hits.filter((l) => (Number(l.price) || 0) / 100 <= budget);

  // 把原始商品对象（含 images）交回上层做卡片，模型侧只看下面的精简字段
  if (typeof onHits === 'function') {
    try { onHits(hits.slice(0, 5)); } catch (e) { /* 卡片失败不影响工具结果 */ }
  }

  return {
    keyword: kw,
    budgetMax: budget,
    matched: all,
    returned: Math.min(hits.length, 5),
    listings: hits.slice(0, 5).map((l) => ({
      listingId: l.id,
      title: l.title || '',
      price: yuan(l.price),
      condition: l.condition || '',
      zone: l.zone,
      seller: '（点进详情看）'
    }))
  };
}

/**
 * 工具 4：平台整体概况
 * 只读聚合，不需要用户身份。
 */
async function getPlatformStats() {
  let listings = [];
  try { listings = await db.readAllFromDb('listings'); } catch (e) { /* 退回内存 */ }
  if (!listings || !listings.length) {
    try { listings = db.find('listings', () => true); } catch (e) { listings = []; }
  }
  const onSale = listings.filter((l) => l && l.status === 'on');

  const byZone = {};
  onSale.forEach((l) => {
    const z = l.zone || 'other';
    byZone[z] = (byZone[z] || 0) + 1;
  });
  let zones = [];
  try { zones = require('./const').ZONES || []; } catch (e) { zones = []; }
  const zoneStats = Object.keys(byZone)
    .map((code) => {
      const z = zones.filter((x) => x.code === code)[0];
      return { zone: code, name: (z && z.name) || code, count: byZone[code] };
    })
    .sort((a, b) => b.count - a.count);

  const count = (name) => {
    try { return db.find(name, () => true).length; } catch (e) { return 0; }
  };

  /**
   * 字段口径要写死，否则模型会混。
   *
   * 真机事故：答「平台共有 98 件商品在售」，接着列了 9 个分区共 87 件——
   * 98 是 listings 总条数（含已售出、已下架），87 才是在售。模型看到两个数
   * 就挑了个大的说。现在把「累计」那个改名成长句，并给一句 note 兜底。
   */
  const zonesTotal = zoneStats.reduce((s, z) => s + (Number(z.count) || 0), 0);

  return {
    onSaleListings: onSale.length,
    zones: zoneStats,
    zonesTotal: zonesTotal,                     // 恒等于 onSaleListings
    allListingsIncludingSold: listings.length,  // 历史累计，回答「在卖多少」时不要用
    users: count('users'),
    orders: count('orders'),
    note: '回答「有多少东西在卖」只能用 onSaleListings（等于 zonesTotal）；allListingsIncludingSold 含已卖出和下架，不要拿来回答在售数量'
  };
}

/**
 * 执行工具。永远不抛异常：任何失败都返回 { error }，交给模型自己决定要不要换个问法。
 * @param {string} name 工具名
 * @param {object} args 模型给的参数（可能不合法）
 * @param {object} user 当前用户
 */
async function runTool(name, args, user, onHits) {
  if (TOOL_NAMES.indexOf(name) === -1) {
    return { error: '未知工具：' + name + '，可用工具：' + TOOL_NAMES.join('、') };
  }
  try {
    if (name === 'get_my_orders') return await getMyOrders(user, args);
    if (name === 'get_listing_detail') return await getListingDetail(user, args);
    // onHits：把检索到的原始商品交回上层做卡片（返回给模型的是裁剪过的精简版）
    if (name === 'search_listings') return await searchListingTool(user, args, onHits);
    if (name === 'get_platform_stats') return await getPlatformStats(user, args);
    return { error: '工具未实现：' + name };
  } catch (e) {
    return { error: '工具执行失败：' + (e && e.message ? e.message : '未知错误') };
  }
}

module.exports = {
  TOOLS, TOOL_NAMES, runTool,
  getMyOrders, getListingDetail, searchListingTool, getPlatformStats
};
