'use strict';
/**
 * AI 主链路接口（本地镜像版）
 *
 * 与 `cloudfunctions/campus/route-ai.js` 的路由、参数、返回结构完全一致，
 * 只有 require 路径深度不同（check-mirror.js 校验的是路由指纹，不是逐字节）。
 *
 *   POST /api/ai/listing-assist  发布辅助
 *   POST /api/ai/search          自然语言找货
 *   POST /api/ai/moderate        违规审核
 *   POST /api/ai/worth           详情页估价：帮你看值不值
 */
const ai = require('../ai-assist');
const db = require('../db');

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
   * 诊断：模型配置到底有没有生效（只读、不回显完整 key）。
   * 与云函数版同路径同结构，便于本地和云端对照。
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

    return await ai.listingAssist({
      title,
      desc,
      zone: String(b.zone || '').trim(),
      tradeMode: String(b.tradeMode || '').trim(),
      condition: String(b.condition || '').trim()
    });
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
   * 入参是商品 id（推荐）或直接给字段；按 id 取库里的商品，避免前端传价与库不一致。
   * 只读，不需要登录 —— 买家看详情页时未登录是常态。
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
