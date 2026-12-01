'use strict';
/**
 * AI 主链路接口（云函数版）
 *
 *   POST /api/ai/listing-assist  发布辅助：标题/描述/标签/建议价（RAG：注入平台同类在售样本）
 *   POST /api/ai/search          自然语言找货：解析预算与品类 → 检索 → 大模型重排
 *   POST /api/ai/moderate        违规审核：规则 + 大模型，取更严的一方
 *   POST /api/ai/worth           详情页估价：帮你看值不值（只读，不需登录）
 *
 * 四个接口的共同约定：
 *   - **永不因为大模型失败而报错**：无 key、超时、返回非 JSON 都回落内置引擎，
 *     返回里用 `source: 'llm' | 'rule'` 标明来源，前端可据此提示「AI 思考中」之类的文案。
 *   - 只在登录后可用（发布辅助、找货都跟用户相关），未登录返回 401，
 *     与项目其余接口一致，前端 api.js 收到 401 会清 token。
 *
 * ⚠️ 与 `server/src/routes/ai.js` 是镜像代码，路由必须同步（check-mirror.js 会校验）。
 */
const ai = require('./ai-assist');
const db = require('./db');

function fail(message, status) {
  const e = new Error(message);
  e.status = status || 400;
  throw e;
}

function needUser(ctx) {
  if (!ctx.user) fail('请先登录', 401);
  return ctx.user;
}

module.exports = (route) => {
  /**
   * 诊断：模型配置到底有没有生效。
   *
   * 只读、不需要登录，且**永不回显完整 key**（只给尾 6 位）。
   * 用途：页面一直显示「离线规则引擎」时，先看一眼 source 是 env / db / builtin 哪一个，
   * 就能判断是配置没生效、还是库里存了坏 key、还是根本没配。
   */
  route('GET', '/api/ai/debug', () => {
    const c = ai.llmConfig();
    return {
      enabled: c.enabled,
      source: c.source,                                  // env | db | builtin | none
      baseUrl: c.baseUrl,
      model: c.model,
      keyTail: c.apiKey ? String(c.apiKey).slice(-6) : '',
      keyLen: c.apiKey ? String(c.apiKey).length : 0
    };
  });
  /** 发布辅助 */
  route('POST', '/api/ai/listing-assist', async (ctx) => {
    needUser(ctx);
    const b = ctx.body || {};
    const title = String(b.title || '').trim();
    const desc = String(b.desc || '').trim();
    if (!title && !desc) fail('先写一句标题或描述，AI 才有依据');

    const out = await ai.listingAssist({
      title,
      desc,
      zone: String(b.zone || '').trim(),
      tradeMode: String(b.tradeMode || '').trim(),
      condition: String(b.condition || '').trim()
    });

    return out;
  });

  /** 自然语言找货 */
  route('POST', '/api/ai/search', async (ctx) => {
    const b = ctx.body || {};
    const q = String(b.query || b.q || '').trim();
    if (!q) fail('说一句想找什么，比如「200 以内能打游戏的显示器」');
    if (q.length > 60) fail('这句话太长了，精简一点更好找');

    return await ai.smartSearch(q);
  });

  /** 违规审核 */
  route('POST', '/api/ai/moderate', async (ctx) => {
    const b = ctx.body || {};
    const title = String(b.title || '').trim();
    const desc = String(b.desc || '').trim();
    if (!title && !desc) return { level: 'low', hits: [], reason: '', suggestion: '', source: 'rule' };

    return await ai.moderateText(title, desc);
  });

  /**
   * 详情页估价：帮你看值不值。
   *
   * 入参是商品 id（推荐）或直接给字段。按 id 取库里的商品，避免前端传来的
   * 价格与库里不一致时给出错误结论。只读，不需要登录 —— 买家看详情页时
   * 还没登录是常态，拦住会让这个能力形同不存在。
   */
  route('POST', '/api/ai/worth', async (ctx) => {
    const b = ctx.body || {};
    let l = null;

    if (b.id != null) {
      const id = Number(b.id);
      if (!id) fail('商品 id 不合法');
      l = db.find('listings', (x) => x && Number(x.id) === id)[0] || null;
      if (!l) fail('商品不存在或已下架', 404);
    } else if (b.title || b.price) {
      // 允许直接传字段（发布预览页也要能用），但没有标题就没有检索依据
      if (!String(b.title || '').trim()) fail('给个商品标题，AI 才有依据');
      l = {
        title: String(b.title || '').trim(),
        desc: String(b.desc || '').trim(),
        price: Number(b.price) || 0,
        zone: String(b.zone || '').trim(),
        priceUnit: String(b.priceUnit || '').trim(),
        attrs: b.attrs || {},
        condition: String(b.condition || '').trim(),
        tradeMode: String(b.tradeMode || 'sell')
      };
    } else {
      fail('请传商品 id，或至少给出标题');
    }

    return await ai.worthCheck(l);
  });
};
