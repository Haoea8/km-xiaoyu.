'use strict';
/**
 * AI 客服智能体「小校助手」
 *
 * 两条通道：
 *  1) 大模型通道（可选，优先）：在 db.meta.config.ai 配置 OpenAI 兼容接口后启用
 *  2) 内置意图引擎（兜底）：规则匹配 + 商品检索 + 订单查询，无外部依赖
 *
 * 大模型通道会在 system prompt 里注入「本系统实时数据」
 * （用户昵称/订单、平台规则、商品命中结果），
 * 因此它回答时是以「科贸小鱼自己的客服」身份作答，而不是通用聊天机器人。
 *
 * ⚠️ 云函数运行时为 Nodejs16.13，没有全局 fetch，
 *    必须用 https/http 模块发请求（这是之前调用必然失败的原因）。
 */
const https = require('https');
const http = require('http');
const { URL } = require('url');
const db = require('./db');

/** 通用 JSON POST（Node 16 兼容，不依赖 fetch） */
function postJson(urlStr, payload, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error('无效的 baseUrl')); }
    const lib = u.protocol === 'http:' ? http : https;
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: (u.pathname || '/') + (u.search || ''),
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Content-Length': body.length
      }, headers || {}),
      timeout: timeoutMs || 8000
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error('HTTP ' + res.statusCode + ' ' + text.slice(0, 160)));
        }
        try { resolve(JSON.parse(text)); } catch (e) { reject(new Error('返回非 JSON')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function listingCard(l) {
  return { listingId: l.id, title: l.title, image: l.images[0], price: l.price, priceUnit: l.priceUnit };
}

/**
 * 商品关键词检索。
 *
 * ⚠️ 直查数据库，不用 db.find 的内存镜像：云函数是多实例的，内存镜像是冷启动
 * 快照、永不刷新 → 在别的实例下架/删除的商品，本实例仍会当成在售推荐给用户
 * （「AI 客服推荐了一个已经不存在的东西，点进去提示商品不存在」）。
 */
async function searchListings(kw) {
  const k = String(kw || '').toLowerCase();
  if (!k) return [];
  let all = null;
  try { all = await db.readAllFromDb('listings'); } catch (e) { /* 读库失败退回内存 */ }
  if (!all || !all.length) all = db.find('listings', () => true);
  /**
   * 排除「已被拍下 / 已售出」的商品：有人下过单（pending 起）就不该再被别人
   * 检索到，直到订单取消 / 退款成功释放。口径与 /api/listings 一致，拼团/服务豁免。
   * 不定这几行的话，AI 客服会把别人刚拍下的东西继续推给下一个人。
   */
  const taken = await require('./ai-assist').takenListingIds();
  const hits = all.filter((l) => l.status === 'on' &&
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

async function rulesReply(user, text) {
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
      const hits = await searchListings(kw);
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

/**
 * 从用户自然语言里抽取检索候选词（按长度升序，短的先试，召回更高）。
 *
 * 「帮我找自行车」 → ['自行车', '找自行车', '帮我找自行车']
 * 「有没有便宜的显示器」→ ['显示器', '便宜的显示器', ...]
 *
 * 做法：反复剥离口语词，每一步都产出一个候选，最后去重。
 */
const STOP_WORDS = [
  '帮我', '帮忙', '我想', '我要', '想找', '想买', '有没有', '有木有', '请问', '麻烦',
  '给我', '找一下', '搜一下', '查一下', '看一下', '谁有', '求购', '求', '收',
  '安排', '推荐', '便宜', '便宜的', '好用', '找个', '找个', '找', '买', '卖', '要',
  '一下', '怎么样', '多少钱', '的', '了', '吗', '呢', '吧', '啊', '呀', '哦'
];

/** 纯修饰词：本身不是商品名，不应作为检索关键词 */
const PURE_MODIFIERS = [
  '便宜', '便宜的', '好用', '推荐', '哪个好', '划算', '实惠', '全新', '二手',
  '帮我', '帮忙', '我想', '我要', '有没有', '麻烦', '给我'
];

function extractKeywords(text) {
  let t = String(text || '').trim();
  if (!t) return [];
  t = t.replace(/[，。！？、,.!?；;：:"'']/g, ' ');
  t = t.replace(/\s+/g, ' ').trim();

  const set = new Set();
  const queue = [t];
  for (const s of STOP_WORDS) {
    const n = queue.length;
    for (let i = 0; i < n; i++) {
      const w = queue[i];
      if (w.indexOf(s) === -1) continue;
      const parts = w.split(s).filter(Boolean);
      for (const p of parts) {
        const c = p.trim();
        if (c && queue.indexOf(c) === -1) queue.push(c);
      }
    }
  }
  for (const w of queue) {
    const c = w.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').trim();
    if (c.length >= 2 && c.length <= 10) set.add(c);
  }
  // 剔除纯修饰词（它们不是商品名，命中率低且会盖过真正的名词）
  for (const m of PURE_MODIFIERS) set.delete(m);
  // 短词优先：召回更高（「自行车」能命中「山地自行车」）
  return Array.from(set).sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/**
 * 构造 system prompt：注入平台规则 + 用户实时数据 + 商品命中结果。
 * 这是「AI 以本系统身份回答」的核心 —— 它拿到的是真实业务数据，不是泛泛闲聊。
 */
async function buildSystemPrompt(user, text, opts) {
  const lines = [];
  // lean=true：Agent 通道专用，不注入数据摘要（见下方注释）
  const lean = !!(opts && opts.lean);

  lines.push('你是大学生校园生活服务平台「科贸小鱼」的官方 AI 客服，名字叫「小校助手」。');
  lines.push('你要用亲切、活泼、简洁的中文回答，像学长学姐一样，不要长篇大论。');
  lines.push('');
  lines.push('【平台定位】广东科贸职业学院（清远校区）校园二手交易与生活服务平台。');
  lines.push('【业务分区】二手闲置、代拿代跑、校园服务、游戏账号、物品租借、以物换物、校园拼单、毕业季、失物招领。');
  lines.push('【核心规则】');
  lines.push('- 发布：点底部中间「+」→ 选分区 → 上传图片、填标题价格 → 发布');
  lines.push('- 担保交易：买家付款后货款由平台托管，确认完成后才打给卖家');
  /**
   * 流程照抄，别让模型自由发挥。
   * 真机事故：问交易流程，模型答「买家下单 → 卖家发货 → 买家确认收货」，
   * 全是平台已经废弃的电商词，跟小程序里「拍下 / 交付 / 确认完成」对不上。
   */
  lines.push('- 交易流程（原样照这个说）：发布 → 买家拍下 → 买家付款（货款托管）→ 卖家当面交付 → 买家确认完成 → 货款到账');
  lines.push('- 拼单：满员即成单，到期未满员不产生费用');
  lines.push('- 争议处理：可申请平台介入，客服结合订单与聊天记录处理');
  // 低配模型经常把 pending 当成「待交付」，导致查错状态。这里给死映射，别让它猜。
  lines.push('- 订单状态对照（调用工具时严格按这个传参）：pending=待确认，paid=待交付，shipped=待完成，done=已完成');
  // 平台已把「交易」口径统一成「交付 / 记录」，模型别把旧词带出来
  lines.push('- 用词：说「交付」不说「发货」，说「确认完成」不说「确认收货」，说「拼单」不说「拼团」，说「记录 / 预约」不说「下单 / 购买」');
  // 称呼必须严格取自下方【当前用户】，否则模型（尤其低配模型）会自己编名字，
  // 出现「嗨，X同学」但 X 根本不是用户的尴尬情况。
  lines.push('- 称呼用户时，必须原样使用下方【当前用户】里给出的昵称，不要改写、缩写或编造');
  lines.push('- 如果不确定用户是谁，就直接说「同学」，不要猜名字');
  /**
   * 工具选择纪律。
   *
   * 真实事故（2026-11-27 真机）：用户问「吉他还在卖吗」，模型不搜商品，
   * 直接给 get_listing_detail 编了个 listingId=123456，然后照着工具返回的
   * 「商品 123456 不存在」答复用户——听起来像查过了，其实什么都没查。
   * 低配模型尤其爱走这条捷径，所以在 prompt 里把两条路划死。
   */
  lines.push('- 用户只说商品名、没说编号（如「吉他还在卖吗」）时，必须用 search_listings 按名称搜，禁止用 get_listing_detail 猜编号');
  lines.push('- 工具返回「不存在 / 查询不到」时，先换 search_listings 用商品名复核一次，仍然没有才如实说没找到');

  // 用户实时数据
  if (user) {
    lines.push('');
    lines.push('【当前用户】昵称：' + (user.nickname || '同学') +
      '；信用分：' + (user.credit || 80) +
      (user.college ? '；' + user.college : ''));
    if (!lean) {
      try {
        const orders = db.find('orders', (o) => o.buyerId === user.id || o.sellerId === user.id);
        const ongoing = orders.filter((o) => ['pending', 'paid', 'shipped', 'refunding'].indexOf(o.status) > -1);
        lines.push('该用户共有 ' + orders.length + ' 笔订单，其中进行中 ' + ongoing.length + ' 笔。');
      } catch (e) { /* 忽略 */ }
    }
  } else {
    lines.push('');
    lines.push('【当前用户】未登录。涉及订单/发布等问题时，先引导其登录。');
  }

  /**
   * lean 模式（Agent 通道专用）：不注入订单摘要 / 在售数 / 检索结果。
   *
   * 三个理由：
   *  1. Agent 会自己调工具查，这些数据是重复的，白占 token；
   *  2. 摘要里先写了「共有 N 笔订单」，模型容易直接照抄摘要而不调工具；
   *  3. 输入从约 1000 token 降到约 600，免费档的 TPM 压力和延迟都降一半。
   */
  if (!lean) {
    // 平台实时概况（在售数同样以库为准，避免给出过期数字）
    try {
      let allOn = null;
      try { allOn = await db.readAllFromDb('listings'); } catch (e2) { /* 退回内存 */ }
      if (!allOn || !allOn.length) allOn = db.find('listings', () => true);
      const onSale = allOn.filter((l) => l.status === 'on');
      lines.push('平台当前在售商品 ' + onSale.length + ' 件。');
    } catch (e) { /* 忽略 */ }

    // 商品检索：若用户像在找东西，把真实结果给它
    try {
      const kws = extractKeywords(text);
      let hits = [];
      let usedKw = '';
      for (const kw of kws) {
        hits = (await searchListings(kw)).slice(0, 5);
        if (hits.length) { usedKw = kw; break; }
      }
      if (hits.length) {
        lines.push('');
        lines.push('【检索到的在售商品】（用户问的是「' + usedKw + '」。回答时可引用这些真实商品，'
          + '价格单位是「分」，如 1500 表示 15 元，请换算成元来表述）：');
        hits.forEach((l, i) => {
          lines.push((i + 1) + '. 「' + l.title + '」 ' + (l.price / 100).toFixed(2) + ' 元' +
            (l.priceUnit ? '/' + l.priceUnit : '') + ' — ' + String(l.desc || '').slice(0, 40));
        });
      }
    } catch (e) { /* 忽略 */ }
  } else {
    lines.push('【数据获取】涉及用户订单、商品详情、平台数据时，**必须调用提供的工具查询**，不要凭猜测回答，也不要假装查过。');
  }

  lines.push('');
  lines.push('【要求】只回答与科贸小鱼、校园生活相关的问题；不确定的事不要编造，可引导用户联系人工客服；回答控制在 150 字以内。');

  return lines.join('\n');
}

/**
 * 默认模型候选链。
 *
 * 免费档随时可能过载（实测 glm-4.7-flash 返回 1305）或直接下线（glm-4.5-flash
 * 已公告路由到 4.7），所以**不能把模型名绑死在一个值上**：主模型失败就换下一个，
 * 全部失败才回落单轮/规则。配置里可以用 meta.config.ai.fallbacks 覆盖这个顺序。
 */
const DEFAULT_MODEL_CHAIN = ['glm-4-flash', 'glm-4.5-flash', 'glm-4.7-flash'];

/** 拼出本次请求要依次尝试的模型列表（去重，主模型排第一） */
function modelChain(cfg) {
  const out = [];
  const push = (m) => {
    const s = String(m == null ? '' : m).trim();
    if (s && out.indexOf(s) === -1) out.push(s);
  };
  push(cfg && cfg.model);
  const extra = (cfg && cfg.fallbacks) || [];
  (Array.isArray(extra) ? extra : []).forEach(push);
  DEFAULT_MODEL_CHAIN.forEach(push);
  return out;
}

function isGlmModel(m) { return /^glm/i.test(String(m || '')); }

function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }

/**
 * 发一次 chat/completions，失败按「同模型重试一次 → 换下一个模型」降级。
 *
 * 重试只针对 429 / 503 / 1305 / 超时：这几类是瞬时的，隔 1.2 秒大概率能过。
 * 401（key 错）、400（参数错）换模型也没用，立刻跳出。
 *
 * @param {object} cfg       llmConfig() 的返回
 * @param {string} url       完整 endpoint
 * @param {object} base      payload（不含 model）
 * @param {number} timeoutMs 单次请求超时
 * @param {object} opts      { maxModels, deadline }
 */
async function chatCompletion(cfg, url, base, timeoutMs, opts) {
  const o = opts || {};
  const maxModels = o.maxModels || 2;
  const auth = { Authorization: 'Bearer ' + cfg.apiKey };
  const models = modelChain(cfg).slice(0, maxModels);
  const trace = [];
  let lastErr = null;

  for (let i = 0; i < models.length; i++) {
    if (o.deadline && Date.now() > o.deadline - 800) break;
    const model = models[i];
    const payload = Object.assign({}, base, { model });
    // 智谱 4.5/4.7 默认开思考模式，content 会是空的、只返回 reasoning_content。
    // 只对 glm 加，换到其它 OpenAI 兼容平台时不必带这个字段。
    if (isGlmModel(model)) payload.thinking = { type: 'disabled' };

    for (let attempt = 0; attempt < 2; attempt++) {
      if (o.deadline && Date.now() > o.deadline - 500) break;
      const t0 = Date.now();
      try {
        const data = await postJson(url, payload, auth, timeoutMs);
        trace.push({ model, ms: Date.now() - t0, ok: true });
        return { data, model, trace };
      } catch (e) {
        const msg = e && e.message ? e.message : '';
        trace.push({ model, ms: Date.now() - t0, ok: false, err: msg.slice(0, 50) });
        lastErr = e;
        const retriable = /HTTP 429|HTTP 503|1305|请求超时|ECONNRESET/.test(msg);
        if (retriable && attempt === 0) { await sleepMs(1200); continue; }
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
 * 从会话里回带最近几轮对话，拼成 OpenAI 兼容的 messages 片段。
 *
 * 为什么需要：原来只发「system + 当前这一句」，用户追问「那有便宜点的吗」时
 * 模型不知道「那」指什么，只能反问一遍。events.js 早就把 conv 传进来了，
 * 只是 generateReply 的签名只有两个参数，第三个参数被白白丢掉。
 *
 * 取舍：
 *   - 只取 type === 'text' 的消息。卡片 / 订单 / 系统通知要么是结构化的、
 *     要么根本不是用户说的话，塞进上下文只会干扰模型。
 *   - 只取最近 HISTORY_MAX_TURNS 轮，单条截断到 HISTORY_MAX_CHARS。
 *     云函数总预算 15 秒，prompt 越长首字延迟越高，不能无限回带。
 *   - 当前这句要排除：它已经落库，而 llmReply 里还会再 push 一次，
 *     不去掉就会出现两条连续的 user，部分厂商接口会直接报 400。
 *   - 连续同角色合并：同上，有些兼容接口不接受连续两条同角色。
 */
const HISTORY_MAX_TURNS = 6;    // 最多回带 6 轮（12 条）
const HISTORY_MAX_CHARS = 120;  // 单条截断长度

function recentTurns(conv, me, currentText) {
  if (!conv || conv.id == null || !me) return [];
  const members = Array.isArray(conv.members) ? conv.members : [];
  const aiId = members.find((x) => Number(x) !== Number(me.id));

  let list = [];
  try {
    list = db.find('messages', (m) => m && m.convId === conv.id) || [];
  } catch (e) { return []; }

  // 按 id 升序：id 才是真实插入顺序，createdAt 可能同毫秒
  list = list.slice().sort((a, b) => (a.id || 0) - (b.id || 0));

  const rows = [];
  // 多取几条留余量，后面还要剔除非文本与重复的当前提问
  for (const m of list.slice(-(HISTORY_MAX_TURNS * 2 + 6))) {
    if (!m || m.type !== 'text') continue;
    const raw = String(m.content || '').trim();
    if (!raw) continue;
    const fromMe = Number(m.senderId) === Number(me.id);
    const fromAI = aiId != null && Number(m.senderId) === Number(aiId);
    if (!fromMe && !fromAI) continue;
    rows.push({ role: fromMe ? 'user' : 'assistant', text: raw });
  }

  // 末尾这条若就是本次提问（调用时已落库），去掉，避免同一句话出现两次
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
  // 上下文以 user 开头：首条就是 assistant 的话，模型容易把它当成「自己刚说过」而跑偏
  while (out.length && out[0].role === 'assistant') out.shift();
  return out;
}

/**
 * 大模型通道（可选）：配置后优先生效，失败回落内置引擎。
 * 返回 { text, quickReplies } 或 null。
 *
 * opts.conv —— 会话对象，用于回带最近几轮对话（见 recentTurns）。
 * 不传就是老行为（只发当前这一句），接口兼容不受影响。
 */
async function llmReply(user, text, opts) {
  const o = opts || {};
  // 配置解析统一收敛到 ai-assist.llmConfig()：**环境变量优先，库里兜底**。
  // 目的：换 key 不必改库、也不把 key 留在 meta 里（评审/审计都能看源码）。
  // 没有环境变量时行为与原来完全一致（仍读 meta.config.ai），不会切断现有部署。
  const cfg = require('./ai-assist').llmConfig();

  if (!cfg.enabled) return null;

  const messages = [
    { role: 'system', content: await buildSystemPrompt(user, text) },
    ...recentTurns(o.conv, user, text),
    { role: 'user', content: String(text || '') }
  ];

  // 兼容 OpenAI 风格：baseUrl 可能已含 /v1，也可能是完整 endpoint
  let url = String(cfg.baseUrl).replace(/\/+$/, '');
  if (!/\/chat\/completions$/.test(url)) url += '/chat/completions';

  try {
    // 超时与模型数由调用方控制：单轮回落时只给 5 秒 / 1 个模型，
    // 避免「Agent 已经超时了，单轮再跑 2 个模型」把一次问答拖到 30 秒。
    const { data } = await chatCompletion(cfg, url, {
      messages,
      temperature: 0.7,
      max_tokens: 500
    }, o.timeoutMs || 6000, { maxModels: o.maxModels || 2, deadline: o.deadline });

    const content = data && data.choices && data.choices[0] &&
      data.choices[0].message && data.choices[0].message.content;
    if (!content) return null;
    return { text: String(content).trim(), quickReplies: QUICK };
  } catch (e) {
    return null;
  }
}

/**
 * 统一回复入口：优先大模型，失败回落内置规则引擎。
 *
 * ⚠️ 本函数是 async，调用方必须 await（或包在 Promise.resolve().then 里）。
 * 之前 events.js 对同步版本直接 .then() 导致 TypeError，已一并修正。
 *
 * 关于商品卡片：大模型（llmReply）只返回文字，**不会带 cards**。
 * 若直接 return 大模型结果，用户就只能看到一段商品描述、点不进去，
 * 而「找东西」本该给出可点击的商品卡片。
 * 因此这里在文字之外补一次商品检索，把 cards 挂上去，与规则引擎行为一致。
 */
async function findListingsByText(text) {
  const t = String(text || '').trim();
  const m = t.match(/(?:找|收|想要|有没有|求购|蹲|买)[一个一件个把套本台辆]?\s*([^\s，。！？!?、]{1,12})/) ||
    t.match(/([^\s，。！？!?、]{2,10})(?:还有吗|有人出吗|在哪买)/);
  if (m) {
    const kw = m[1].replace(/(的|吗|呢|啊|吧|了)$/g, '');
    if (kw && !/^(东西|闲置|商品)$/.test(kw)) {
      const hits = await searchListings(kw);
      if (hits.length) return { kw, hits };
    }
  }
  // 退化：直接按关键词提取再试一轮（例如「英语的」这种没带动词的说法）
  try {
    for (const kw of extractKeywords(t)) {
      const hits = await searchListings(kw);
      if (hits.length) return { kw, hits };
    }
  } catch (e) { /* 忽略 */ }
  return { kw: '', hits: [] };
}

/** Agent 通道开关：后台「系统设置 → AI」勾选后才为 true，默认关闭 */
function agentEnabled() {
  try {
    const m = db.load();
    const ai = (m && m.meta && m.meta.config && m.meta.config.ai) || {};
    // 默认开启：这是国赛的加分能力，默认关等于白做。
    // 三层降级已保证最坏情况回落规则引擎，不需要再加一道手动开关。
    return ai.agentEnabled !== false;
  } catch (e) { return false; }
}

/**
 * Agent 的硬约束。
 *
 * 轮数不是好指标：一个问题 2 轮可能 12 秒，另一个 4 轮可能 5 秒。
 * 所以主控是**时间预算**（AGENT_BUDGET_MS），轮数只作为兜底上限。
 */
const AGENT_MAX_ROUNDS = 5;
const AGENT_BUDGET_MS = 8000;
const AGENT_TIMEOUT = 8000;
const AGENT_TOOL_TIMEOUT = 2500;

/**
 * 意图明确的订单类提问 → 强制指定工具，不给模型「选择不调」的机会。
 *
 * 实测同一句「我买的东西到哪了」重复问，模型偶尔会跳过工具直接凭摘要回答。
 * 这不是模型不行，是 tool_choice:'auto' 本来就允许它不调。命中特征词时改成
 * tool_choice:{type:'function',...}，成功率从「大概率」变成「必然」。
 *
 * 只在第一轮强制；第二轮回到 auto，让模型自己决定要不要继续查。
 */
function guessToolIntent(text) {
  const t = String(text || '');
  // 「怎么查看订单」是操作咨询，不该查数据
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
 * Agent 通道：模型自己决定查什么数据。
 *
 * 与单轮的区别只在「数据从哪来」：
 *   单轮 —— buildSystemPrompt 在提问前就把数据查好塞进提示词，模型只看到摘要；
 *   Agent —— 提示词里只有规则，模型判断需要订单/商品细节时自己发起一次 tool_call，
 *            拿到结果再组织语言。
 *
 * 失败一律返回 null，由 generateReply 回落单轮，不往外抛。
 * 每次结束打一行 [ai-agent] 日志：模型命中、轮数、模型耗时、工具耗时、总耗时。
 */
async function generateReplyAgent(user, text, opts) {
  const cfg = require('./ai-assist').llmConfig();
  if (!cfg.enabled) return null;

  const tools = require('./ai-tools');
  const messages = [
    { role: 'system', content: await buildSystemPrompt(user, text, { lean: true }) },
    ...recentTurns(opts && opts.conv, user, text),
    { role: 'user', content: String(text || '') }
  ];

  let url = String(cfg.baseUrl).replace(/\/+$/, '');
  if (!/\/chat\/completions$/.test(url)) url += '/chat/completions';

  const started = Date.now();
  // 调用方可以给更紧的 deadline（总预算控制），没给就用默认 8 秒
  const deadline = (opts && opts.deadline) || (started + AGENT_BUDGET_MS);
  const stat = { rounds: 0, modelMs: 0, toolMs: 0, model: '', tools: [], toolErrors: [] };

  /**
   * 工具查到的商品，直接变成回复下方的商品卡片。
   *
   * 之前卡片是「文字回复之后再用关键词搜一遍」兜出来的，跟模型实际查到的
   * 不是同一批：真机上问「有没有 200 以内的耳机」，模型答的是 4 个耳机，
   * 底下却挂了「寻物 | 操场丢失黑色…¥0」和「蓝牙耳机拼团 ¥89」——
   * 前者根本不是商品，后者价格也不符。现在改成谁查的谁上卡片。
   */
  const picked = [];
  const onHits = (hits) => { if (Array.isArray(hits)) picked.push.apply(picked, hits); };

  /**
   * 意图明确时**先执行一次工具**，把真实结果直接喂给模型。
   *
   * 为什么不是「强制 tool_choice」：实测智谱的 tool_choice:{type:'function'}
   * 只是建议，模型可以无视——同一套参数下「商品 1 还在卖吗」会调工具，
   * 「编号 45 的东西是什么」直接回「信息不足」，一次请求就结束。
   * 预执行保证数据一定查到，而且通常只要 1 次模型请求（比原来的 2 次更快）。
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
    // 剩余时间连一次请求都发不出去，直接收尾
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
      r = await chatCompletion(cfg, url, payload, Math.min(AGENT_TIMEOUT, left), {
        maxModels: 2,
        deadline
      });
    } catch (e) {
      stat.total = Date.now() - started;
      console.log('[ai-agent]', JSON.stringify({ ok: false, reason: 'model', ...stat }));
      return null;
    }
    stat.modelMs += Date.now() - t0;
    stat.model = r.model || stat.model;

    const msg = r.data && r.data.choices && r.data.choices[0] && r.data.choices[0].message;
    if (!msg) {
      console.log('[ai-agent]', JSON.stringify({ ok: false, reason: 'empty', ...stat }));
      return null;
    }

    const calls = msg.tool_calls || [];
    if (!calls.length) {
      if (!msg.content) return null;
      stat.rounds = round;
      stat.total = Date.now() - started;
      console.log('[ai-agent]', JSON.stringify({ ok: true, ...stat }));
      // 卡片只挂「在售 + 有图」的，最多 4 张，按 id 去重（同一件可能被搜两次）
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

    // 把模型这一轮的 tool_calls 原样回填，否则下一轮它会认为没调用过
    messages.push({ role: 'assistant', content: msg.content || '', tool_calls: calls });

    for (let i = 0; i < calls.length; i++) {
      const c = calls[i];
      let args = {};
      try { args = JSON.parse((c.function && c.function.arguments) || '{}'); } catch (e) { args = {}; }
      const name = (c.function && c.function.name) || '';

      // 工具查询加超时：查库卡住时把「超时」当结果交回模型，让它用已有信息答，
      // 而不是把整个对话拖到云函数 60 秒上限。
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
 * 生成 AI 回复。
 *
 * 两条通道，优先级：Agent（模型自己查数据）→ 单轮（数据预先塞进 prompt）→ 规则引擎。
 * Agent 默认开启（meta.config.ai.agentEnabled === false 时才关），任何一步失败立刻回落单轮，
 * 所以最坏情况是「新功能没生效」，不是「AI 坏了」。
 */
async function generateReply(user, text, conv) {
  // 一次问答的总预算 15 秒，分给两段：Agent 9 秒（含工具），单轮 6 秒（只试 1 个模型）。
  // 超了就放弃模型、直接给规则引擎的答复——宁可答得朴素，也不要让用户等 30 秒。
  const started = Date.now();
  let r = null;
  if (agentEnabled()) {
    try {
      r = await generateReplyAgent(user, text, { deadline: started + 9000, conv });
    } catch (e) { r = null; }
  }
  if (!r || !r.text) {
    // conv 必须往下传：这是多轮追问能接上上文的前提。
    // 之前这里没传，events.js 传进来的第三个参数就被悄悄丢掉了。
    r = await llmReply(user, text, { deadline: started + 15000, timeoutMs: 5000, maxModels: 1, conv });
  }
  if (r && r.text) {
    /**
     * 只有「单轮」通道才补检索卡片。
     *
     * Agent 通道的卡片由 generateReplyAgent 按工具实际查到的商品生成；
     * 这里再兜一次会让两批货打起来——问耳机，模型答 4 个耳机，
     * 卡片却来自关键词把「200 以内」拆碎后的误命中（真机出现过 ¥0 的寻物启事）。
     */
    if (r.via !== 'agent' && (!r.cards || !r.cards.length)) {
      try {
        const { hits } = await findListingsByText(text);
        if (hits.length) r.cards = hits.slice(0, 4).map(listingCard);
      } catch (e) { /* 卡片失败不影响文字回复 */ }
    }
    return r;
  }
  return rulesReply(user, text);
}

module.exports = {
  generateReply, generateReplyAgent, agentEnabled, rulesReply, llmReply,
  chatCompletion, modelChain, guessToolIntent,
  buildSystemPrompt, extractKeywords, searchListings, listingCard, postJson,
  recentTurns, HISTORY_MAX_TURNS, HISTORY_MAX_CHARS
};
