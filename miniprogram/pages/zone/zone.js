/**
 * 搜索 / 专区 / 标签列表
 * 参数：zone（分区代码）、keyword（关键词）、tag（商品标签）、focus=1（自动聚焦搜索框）
 */
const app = getApp();
const api = require('../../utils/api');
const util = require('../../utils/util');
const { ZONES, ZONE_MAP } = require('../../utils/const');

const SORTS = [
  { key: 'recommend', label: '综合' },
  { key: 'new', label: '最新' },
  { key: 'price_asc', label: '价格↑' },
  { key: 'price_desc', label: '价格↓' },
  { key: 'hot', label: '热度' }
];

/**
 * AI 结果卡片的装饰。
 * 后端返回的是 `image`（原图路径，可能是 /static/ 或 cloud://），
 * 列表用的是 `cover`，这里统一转一次 —— 与 `fetch()` 里的映射保持一致，
 * 否则 AI 卡片会是一块白底（image 组件拿到 cloud:// 前缀的相对路径）。
 */
function decoCard(x) {
  return Object.assign({}, x, {
    cover: api.abs(x.image || ''),
    priceText: util.fmtPrice(x.price),
    imgFail: false
  });
}

Page({
  data: {
    statusBar: 20,
    zones: ZONES,
    zone: '',
    /** 分区 chip 行是否已滑到最右：到了就关掉右缘渐隐 */
    zoneAtEnd: false,
    /** AI 找货卡片行同上 */
    aiAtEnd: false,
    zoneName: '全部好物',
    zoneColor: '#1FA45B',
    /**
     * 商品标签筛选（点首页推荐标签进来）。
     * 与 keyword 分开：keyword 是模糊搜索，tag 是「带这个标签的商品」精确筛选。
     */
    tag: '',
    keyword: '',
    hotWords: [],
    history: [],
    focus: false,
    sorts: SORTS,
    sort: 'recommend',
    onlyOnSale: true,
    list: [],
    page: 1,
    hasMore: true,
    loading: true,
    loadingMore: false,
    total: 0,

    /* ---- AI 找货 ---- */
    aiOn: false, hideList: false,
    aiBusy: false,
    aiSummary: '',
    aiItems: [],
    aiSource: '',
    hideList: false
  },

  onLoad(opts) {
    const zone = opts.zone || '';
    const keyword = opts.keyword ? decodeURIComponent(opts.keyword) : '';
    /**
     * 标签筛选（首页推荐标签点进来）。
     * opts.tag 来自 navigateTo 的 query，微信不自动 decode 中文，必须自己 decode。
     */
    const tag = opts.tag ? decodeURIComponent(opts.tag) : '';
    const z = ZONE_MAP[zone];
    this.setData({
      statusBar: app.globalData.statusBarHeight,
      zone,
      keyword,
      tag,
      zoneName: z ? z.name : (tag ? ('#' + tag) : (keyword ? '搜索结果' : '全部好物')),
      zoneColor: z ? z.color : '#1FA45B',
      focus: opts.focus === '1',
      history: wx.getStorageSync('searchHistory') || []
    });
    this.loadHot();
    this.fetch(true);
    this.measureZoneMax();
  },

  /* 分区 chip 行右缘渐隐：滑到最右收掉，往回滑恢复。
     不用 scrolltolower（横滑视图里常不触发），直接量「内容宽 − 可视宽」。 */
  measureZoneMax() {
    setTimeout(() => {
      wx.createSelectorQuery().in(this)
        .select('.zone-scroll').boundingClientRect()
        .select('.zone-scroll').scrollOffset()
        .exec((res) => {
          const box = res && res[0];
          const off = res && res[1];
          if (!box || !off) return;
          this._zoneMax = Math.max(0, (off.scrollWidth || 0) - box.width);
          const atEnd = (off.scrollLeft || 0) >= this._zoneMax - 2;
          if (atEnd !== this.data.zoneAtEnd) this.setData({ zoneAtEnd: atEnd });
        });
    }, 80);
  },

  onZoneScroll(e) {
    if (this._zoneMax == null) return;
    const atEnd = e.detail.scrollLeft >= this._zoneMax - 2;
    if (atEnd !== this.data.zoneAtEnd) this.setData({ zoneAtEnd: atEnd });
  },

  /* AI 找货卡片行同理：结果出来后量一次宽，滑到最右收掉渐隐 */
  measureAiMax() {
    setTimeout(() => {
      wx.createSelectorQuery().in(this)
        .select('.ai-scroll').boundingClientRect()
        .select('.ai-scroll').scrollOffset()
        .exec((res) => {
          const box = res && res[0];
          const off = res && res[1];
          if (!box || !off) return;
          this._aiMax = Math.max(0, (off.scrollWidth || 0) - box.width);
          const atEnd = (off.scrollLeft || 0) >= this._aiMax - 2;
          if (atEnd !== this.data.aiAtEnd) this.setData({ aiAtEnd: atEnd });
        });
    }, 80);
  },

  onAiScroll(e) {
    if (this._aiMax == null) return;
    const atEnd = e.detail.scrollLeft >= this._aiMax - 2;
    if (atEnd !== this.data.aiAtEnd) this.setData({ aiAtEnd: atEnd });
  },

  async loadHot() {
    try {
      const res = await api.get('/api/search/hot', null, { silent: true });
      this.setData({ hotWords: res.words || [] });
    } catch (e) { /* 忽略 */ }
  },

  async fetch(reset) {
    if (reset) this.setData({ page: 1, hasMore: true, loading: true });
    try {
      const p = reset ? 1 : this.data.page;
      const q = ['page=' + p, 'pageSize=10'];
      if (this.data.zone) q.push('zone=' + this.data.zone);
      if (this.data.tag) q.push('tag=' + encodeURIComponent(this.data.tag));
      if (this.data.keyword) q.push('keyword=' + encodeURIComponent(this.data.keyword));
      if (this.data.sort !== 'recommend') q.push('sort=' + this.data.sort);
      const res = await api.get('/api/listings?' + q.join('&'));
      const list = (res.list || []).map((x) => Object.assign(x, {
        cover: api.abs((x.images && x.images[0]) || ''),
        priceText: util.fmtPrice(x.price),
        modeText: x.tradeMode === 'sell' ? '' : ({
          rent: '出租', barter: '置换', group: '拼单', service: '服务', free: '免费送'
        })[x.tradeMode] || ''
      }));
      this.setData({
        list: reset ? list : this.data.list.concat(list),
        page: p,
        hasMore: !!res.hasMore,
        total: res.total || list.length,
        loading: false,
        loadingMore: false
      });

      // 关键词搜到 0 条时，静默让 AI 再理解一次（只在这一个时机触发，
      // 不跟用户的点击抢状态；失败也不打扰，用户看到的仍是原来的空态）
      if (reset && !list.length && this.data.keyword) this.autoAi();
    } catch (e) {
      this.setData({ loading: false, loadingMore: false });
    }
  },

  /* ---------------- AI 找货 ---------------- */

  /** 搜不到时自动兜底：静默补一次（不弹 loading、不弹错误） */
  autoAi() {
    if (this.data.aiOn || this.data.aiBusy) return;
    this.doAiSearch(true);
  },

  /** 用户主动点「AI 找货」 */
  onAiSearch() {
    if (this.data.aiBusy) return;
    const q = String(this.data.keyword || '').trim();
    if (!q) return wx.showToast({ title: '先说一句想找什么', icon: 'none' });
    this.doAiSearch(false);
  },

  async doAiSearch(quiet) {
    const q = String(this.data.keyword || '').trim();
    if (!q) return;
    /**
     * 请求代次：每次发起都自增，回来时对不上就丢弃。
     *
     * 不这么做会出现「列表已经有结果了，AI 卡片又自己弹出来」——
     * 上一次搜索触发的兜底请求晚到，把 aiOn 重新置 true，盖在正确的列表上（2026-11-15 反馈）。
     */
    const seq = (this._aiSeq = (this._aiSeq || 0) + 1);
    this.setData({ aiBusy: true });
    if (!quiet) wx.showLoading({ title: 'AI 找货中', mask: true });
      try {
        const out = await api.post('/api/ai/search', { query: q }, { silent: true });
        if (seq !== this._aiSeq) {                       // 期间用户已换了搜索，这次结果作废
          // ⚠️ 这里必须先关 loading 再 return。
          // 原代码直接 return，把 showLoading({mask:true}) 留下的全屏透明遮罩
          // 永久留在了页面上 —— 之后点任何地方（包括左上角返回）都没反应，
          // 看起来就是"退不出去"。触发条件是"AI 搜索还没回来就再搜一次"，
          // 完全取决于用户手速，所以表现成随机复现。
          if (!quiet) wx.hideLoading();
          this.setData({ aiBusy: false });               // 必须清 busy，否则按钮永久变灰
          return;
        }
        if (!quiet) wx.hideLoading();
      const items = (out.items || []).map(decoCard);
      /**
       * hideList 只在「用户主动点 AI 找货」时为 true。
       *
       * quiet=true 表示搜索后自动兜底跑的，那种情况关键词列表必须保留——
       * 用户是来浏览全部商品的，不能被 AI 卡片顶掉（2026-11-15 反馈：改成一律隐藏后
       * 普通搜索也看不到列表了，"只能 AI 找货"）。
       */
      this.setData(Object.assign({
        aiBusy: false,
        aiOn: true,
        // 静默兜底（quiet）时补一句说明，否则用户会奇怪「我没点，卡片怎么自己出来了」
        aiSummary: quiet ? ('没搜到精确匹配，' + (out.summary || '')) : (out.summary || ''),
        aiItems: items,
        aiSource: out.source || 'rule'
      }, (!quiet && items.length) ? { total: items.length } : {}));
      this.measureAiMax();
    } catch (e) {
      if (!quiet) wx.hideLoading();
      this.setData({ aiBusy: false });
      if (!quiet) wx.showToast({ title: e.message || 'AI 暂时不可用', icon: 'none' });
    }
  },

  closeAi() { this.setData({ aiOn: false, aiSummary: '', aiItems: [], hideList: false }); },

  loadMore() {
    if (!this.data.hasMore || this.data.loadingMore) return;
    this.setData({ loadingMore: true, page: this.data.page + 1 });
    this.fetch(false);
  },

  onReachBottom() { this.loadMore(); },
  onPullDownRefresh() { this.fetch(true).then(() => wx.stopPullDownRefresh()); },

  onSearchInput(e) { this.setData({ keyword: e.detail.value }); },

  /** 点「搜索」按钮：与软键盘回车走同一条逻辑 */
  onSearchTap() {
    const kw = String(this.data.keyword || '').trim();
    if (!kw) return wx.showToast({ title: '输入想找的东西', icon: 'none' });
    this.onSearchConfirm({ detail: { value: kw } });
  },

  onSearchConfirm(e) {
    const kw = String(e.detail.value || this.data.keyword || '').trim();
    // 换关键词时先收起上一轮的 AI 结果，避免「新查询 + 旧 AI 结论」并排出现
    this._aiSeq = (this._aiSeq || 0) + 1;      // 作废在途的 AI 请求，避免旧结果晚到盖住新列表
    this.setData({ keyword: kw, list: [], aiOn: false, hideList: false, aiItems: [], aiSummary: '', aiBusy: false, zoneName: kw ? '搜索结果' : this.data.zoneName });
    if (kw) this.saveHistory(kw);
    this.fetch(true);
  },

  saveHistory(kw) {
    let h = wx.getStorageSync('searchHistory') || [];
    h = [kw].concat(h.filter((x) => x !== kw)).slice(0, 10);
    wx.setStorageSync('searchHistory', h);
    this.setData({ history: h });
  },

  clearHistory() {
    wx.showModal({
      title: '清空搜索历史', content: '确定要清空全部搜索记录吗？',
      success: (r) => {
        if (!r.confirm) return;
        wx.removeStorageSync('searchHistory');
        this.setData({ history: [] });
      }
    });
  },

  tapWord(e) {
    const kw = e.currentTarget.dataset.w;
    this.setData({ keyword: kw, zoneName: '搜索结果', list: [], aiOn: false, hideList: false, aiItems: [], aiSummary: '' });
    this.saveHistory(kw);
    this.fetch(true);
  },

  onZone(e) {
    const code = e.currentTarget.dataset.k;
    const z = ZONE_MAP[code];
    /**
     * 点分区 chip = 用户主动换维度看货，标签筛选要一起清掉：
     * 否则「#毕业季 + 数码分区」交集经常是 0 件，用户会以为分区里没东西。
     */
    this.setData({
      zone: code,
      tag: '',
      keyword: '',
      zoneName: z ? z.name : '全部好物',
      zoneColor: z ? z.color : '#1FA45B',
      list: [],
      aiOn: false, hideList: false, aiItems: [], aiSummary: ''
    });
    this.fetch(true);
  },

  onSort(e) {
    const s = e.currentTarget.dataset.k;
    if (s === this.data.sort) return;
    this.setData({ sort: s, list: [] });
    this.fetch(true);
  },

  /**
   * 去掉标签筛选，回到当前分区（或全部好物）。
   * 标签是入口参数带来的，去掉之后标题、列表、空态都要跟着复位，
   * 所以统一走这里，不要在 wxml 里直接改 data。
   * zoneName 要按**当前 zone** 重算：带标签进来时若同时有 zone，
   * 写死「全部好物」会让标题与实际分区对不上。
   */
  clearTag() {
    const z = ZONE_MAP[this.data.zone];
    this.setData({
      tag: '',
      zoneName: z ? z.name : (this.data.keyword ? '搜索结果' : '全部好物'),
      list: [], total: 0, loading: true,
      aiOn: false, hideList: false, aiItems: [], aiSummary: ''
    });
    this.fetch(true);
  },

  clearKeyword() {
    this.setData({ keyword: '', aiOn: false, hideList: false, aiItems: [], aiSummary: '' });
    this.fetch(true);
  },

  /**
   * 封面图加载失败：**先自动重试一次**，仍失败才落成占位文字。
   *
   * 为什么要重试：图片链接是云函数签发的临时 https，偶发网络抖动/解码失败时
   * `image` 组件**不会自己重试**，结果就是一块纯背景色 —— 用户看到的就是
   * 「有时候个别商品没有加载出图片」。重试手法是把 src 清空再回填，
   * 逼组件重新发起一次加载（服务端已实测链接本身是 200，重试通常能成）。
   *
   * 不重试直接显示占位是不行的：那等于把「偶发失败」变成「永远没有图」。
   */
  onCoverError(e) {
    const i = Number(e.currentTarget.dataset.index);
    const item = this.data.list[i];
    if (!item) return;
    if (item.retried) {                       // 第二次仍失败 → 明确告诉用户，别留灰块
      this.setData({ ['list[' + i + '].imgFail']: true });
      return;
    }
    this.setData({ ['list[' + i + '].retried']: true });
    const url = item.cover;
    setTimeout(() => {
      this.setData({ ['list[' + i + '].cover']: '' }, () => {
        this.setData({ ['list[' + i + '].cover']: url });
      });
    }, 300);
  },

  goDetail(e) { wx.navigateTo({ url: '/pages/detail/detail?id=' + e.currentTarget.dataset.id }); },

  goBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
    else wx.switchTab({ url: '/pages/index/index' });
  },

  goPublish() {
    if (!app.guard()) return;
    wx.navigateTo({ url: '/pages/publish/publish' + (this.data.zone ? '?zone=' + this.data.zone : '') });
  }
});
