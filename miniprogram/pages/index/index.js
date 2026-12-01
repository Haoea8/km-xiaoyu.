/**
 * 首页：搜索 + 九大分区金刚区 + 特色入口 + AI 智能推荐 + 热门内容
 */
const app = getApp();
const api = require('../../utils/api');
const util = require('../../utils/util');
const { ZONES } = require('../../utils/const');

/**
 * 「不再提示」记的是**这条公告的 id**，不是布尔值。
 * 换一条新公告还会弹一次（否则以后所有运营公告都触达不到），
 * 但同一条公告点过之后，再打开小程序就不再自动弹。
 */
const NOTICE_MUTED_KEY = 'noticeMutedId';

/**
 * 首次进入说明弹窗。
 * 与公告的 noticeMutedId 完全分开存：关掉说明不应连带静音运营公告，
 * 反之亦然 —— 两个弹窗是两件互不相干的事。
 * 这里记布尔值而不是 id：应用级说明只有一条，用户关一次就永久不再弹。
 */
const INTRO_MUTED_KEY = 'introMuted';

/**
 * 按 id 去重，保留首次出现的顺序。
 *
 * 为什么必须有：首页首屏 feed 来自 /api/home，上拉分页来自 /api/listings，
 * 两批会在边界处重叠；wx:key="id" 一旦重复，框架会复用错误的节点，
 * 表现就是「图片不刷新」「几张卡显示同一件商品」，控制台刷
 * Do not set same key "xx" in wx:key。
 */
function uniqById(list) {
  const seen = Object.create(null);
  const out = [];
  (list || []).forEach(function (x) {
    if (!x || seen[x.id]) return;
    seen[x.id] = 1;
    out.push(x);
  });
  return out;
}

Page({
  data: {
    statusBar: 20,
    navBar: 44,
    zones: ZONES,
    notice: null,
    /**
     * 本条公告在**本次会话**里是否已经自动弹过 / 被用户关过。
     * 只挡 maybeAutoNotice() 的重复自动弹出，**不控制横幅显隐**。
     *
     * ⚠️ 原来横幅的 wx:if 用的就是这个字段，导致「关掉弹窗 → 横幅跟着消失」
     *    （用户 2026-11-30 真机反馈：退出弹窗后横幅也没了，但它应该由用户自己关）。
     *    横幅与弹窗是两件事，已拆开：横幅看 noticeBannerClosedId。
     */
    noticeClosed: false,
    /** 这条公告已被「不再提示」永久静音 → 横幅、弹窗都不再出现（读 storage 得出） */
    noticeMuted: false,
    /**
     * 被用户手动点 × 关掉横幅的**公告 id**（不是布尔值）。
     *
     * 为什么记 id 而不是 true/false：
     *   ① 运营换一条新公告，横幅照常出现（否则以后所有公告都触达不到用户）；
     *   ② 退出小程序重进，data 回到初始值 → 横幅照常出现（用户要求的「重进会回来」）。
     * 横幅只由 closeNotice() 关；关弹窗、切走 tab 都不许动它。
     */
    noticeBannerClosedId: '',
    /** 公告弹窗是否打开（点公告横幅 → 弹窗，不跳页） */
    noticeOpen: false,
    /** 公告正文滚动区高度（px）：JS 量出内容高度后下发，0 表示还没量到 */
    npBodyH: 0,
    topics: [],
    hotPosts: [],

    /** AI 推荐 */
    recList: [],
    recReason: '正在为你计算…',
    recTags: [],
    /** 推荐标签行是否已滑到最右：到了就关掉右缘渐隐 */
    rtAtEnd: false,
    personalized: false,
    /**
     * 换一批：自增种子 + 累计已展示 id。
     * 注意是「累计」而不是只有上一批 —— 只传上一批的话，
     * 换到第 3 批时第 1 批的商品又会被捞回来，用户会觉得"没换"。
     */
    recSeed: 0,
    recSeen: [],
    /** 后端告知：候选池里还没看过的还剩几件（0 = 已看完一轮，该重置循环了） */
    recUnseen: 0,
    recRefreshing: false,

    /** 普通瀑布流（未登录/兜底） */
    feed: [],
    page: 1,
    hasMore: true,
    loadingMore: false,
    loading: true,
    user: null
  },

  onLoad() {
    this.setData({ statusBar: app.globalData.statusBarHeight, navBar: app.globalData.navBarHeight });
    // 可见性标记：公告是否弹出必须看它，不能只看数据有没有到。
    // 详见 maybeAutoNotice() 的注释。
    this._visible = true;
    this.onUser = (u) => { this.setData({ user: u }); this.loadRecommend(false, true); };
    app.on('user', this.onUser);
    // 打开小程序第一屏就出说明弹窗（不等首页接口回来，接口挂了也要弹）
    this.maybeIntro();
    this.loadAll();
  },

  onUnload() {
    app.off('user', this.onUser);
  },

  /**
   * 切走或小程序退到后台时，兜底恢复 tabBar。
   *
   * 注意这里还要把 _visible 置 false：首页的 /api/home 是异步的，
   * 用户完全可能在接口回来之前就切到别的 tab。若不置位，接口回来时
   * maybeAutoNotice() 仍会弹公告并压 tabBar，而弹窗挂在已隐藏的首页上，
   * 用户看到的是「当前页的 tabBar 变灰点不动」—— 直接卡死（实测踩过）。
   */
  onHide() {
    this._visible = false;
    if (this.data.noticeOpen) {
      // ⚠️ 这里必须一并置 noticeClosed，不能只清 noticeOpen。
      // 否则切走再回首页时，maybeAutoNotice 认为「没弹过」，公告会一次次重弹。
      // 用户既然已经看到并切走了，本次会话就不该再打扰。
      this.setData({ noticeOpen: false, noticeClosed: true, npBodyH: 0 });
      app.setTabBarMasked(false);
    }
  },

  onShow() {
    this._visible = true;
    app.syncTabBar(this, 'home');
    // 切回来时补弹上次排队中的公告（在别的页面时接口才回来的那种情况）
    this._flushPendingNotice();
    /**
     * 若离开时公告弹窗还开着（onHide 会清掉，但别处可能重开），回来必须重新压住 tabBar：
     * 页面被 syncTabBar 里的越页复位解脱过 mask，弹窗却还挂在 data 里，
     * 这就会出现「弹窗盖着页面、底部 tab 却照样能点」的漏洞。
     */
    if (this.data.noticeOpen) app.setTabBarMasked(true, '/pages/index/index');
    if (!this.data.loading) {
      this.loadRecommend(true);
      // 静默刷新瀑布流：下架 / 重新上架 / 删除后切回首页，列表应立刻同步，
      // 不该再要求用户手动下拉刷新（切 tab 频率不高，多一次请求可以接受）
      this.loadAll(true);
    }
  },

  onPullDownRefresh() {
    this.loadAll().then(() => wx.stopPullDownRefresh());
  },

  onReachBottom() {
    if (this.data.recList.length) return; // 有推荐时不重复加载
    this.loadMore();
  },

  async loadAll(silent) {
    if (!silent) this.setData({ loading: true });
    try {
      const res = await api.get('/api/home');
      // 首屏也按 id 去重：接口若在排序不稳定时给了重复条目，
      // wx:key 冲突会让列表复用错节点（图不刷新 / 显示同一件商品）。
      const feed = uniqById((res.feed || []).map((x) => Object.assign(x, {
        cover: api.abs((x.images && x.images[0]) || ''),
        priceText: util.fmtPrice(x.price)
      })));
      this.setData({
        // 公告整条带回（含 content），顺手补一个相对时间给弹窗用
        notice: res.notice
          ? Object.assign({}, res.notice, { timeText: util.relTime(res.notice.createdAt) })
          : null,
        feed,
        hotPosts: (res.hotPosts || []).map((p) => Object.assign(p, {
          // 头像：过 api.abs 转云存储路径；同时算出「字标兜底」，
          // 图片为空/加载失败时 wxml 里会露出昵称首字，不会是一块白
          author: Object.assign(p.author || {}, util.avatarFallback(p.author), {
            avatar: api.abs(p.author && p.author.avatar)
          }),
          cover: api.abs((p.images && p.images[0]) || '')
        })),
        loading: false
      });
      // 横幅静音状态要与存储对齐（公告可能换了新的一条）
      this.applyNoticeMuted();
      // 小程序一打开就弹一次公告（同一页面实例只弹一次，切 tab 回来不重复）
      this.maybeAutoNotice();
    } catch (e) {
      this.setData({ loading: false });
    }
    this.loadTopics();
    // 下拉刷新 / 首次进入：重置推荐循环，从头给一批。
    // 静默刷新（从详情页切回来）不重置 —— 否则用户刚翻到的推荐会跳回第一批。
    if (!silent) this.loadRecommend(false, true);
  },

  async loadTopics() {
    try {
      const r = await api.get('/api/topics', null, { silent: true });
      this.setData({ topics: (r.list || []).slice(0, 10) });
    } catch (e) { /* 忽略 */ }
  },

  /**
   * 加载 AI 推荐。
   * @param {boolean} silent     静默请求（不弹 loading）
   * @param {boolean} resetSeen  清空累计排除，从第一批重新开始
   */
  async loadRecommend(silent, resetSeen) {
    const seed = resetSeen ? 0 : (this.data.recSeed || 0);
    const seen = resetSeen ? [] : (this.data.recSeen || []);
    if (resetSeen) this.setData({ recSeed: 0, recSeen: [] });
    return this.fetchRecommend(seed, seen, silent);
  },

  /**
   * 真正发请求的一层（与 UI 状态解耦，便于「换一批」显式传参，不依赖 setData 时序）。
   * @param {number} seed
   * @param {number[]} seen  累计已展示过的商品 id
   */
  async fetchRecommend(seed, seen, silent) {
    try {
      const q = [];
      if (seed) q.push('seed=' + seed);
      if (seen && seen.length) q.push('exclude=' + seen.join(','));
      const url = '/api/recommend/home' + (q.length ? '?' + q.join('&') : '');
      const res = await api.get(url, null, { silent: !!silent });
      this.setData({
        recList: (res.list || []).map((x) => Object.assign(x, {
          cover: api.abs((x.images && x.images[0]) || ''),
          priceText: util.fmtPrice(x.price),
          reasonShort: (x.reason || '').replace('你常看这个分区', '常逛分区').replace('符合你的偏好标签', '偏好匹配')
        })),
        recReason: res.reason || '校园热门好物',
        personalized: !!res.personalized,
        recTags: res.topTags || [],
        recUnseen: typeof res.unseen === 'number' ? res.unseen : 0
      });
      this.measureRtMax();
    } catch (e) { /* 忽略 */ }
  },

  async loadMore() {
    if (!this.data.hasMore || this.data.loadingMore) return;
    this.setData({ loadingMore: true });
    try {
      const p = this.data.page + 1;
      const res = await api.get('/api/listings?page=' + p + '&pageSize=10');
      const more = (res.list || []).map((x) => Object.assign(x, {
        cover: api.abs((x.images && x.images[0]) || ''),
        priceText: util.fmtPrice(x.price)
      }));
      // 首屏 feed 来自 /api/home（14 条），上拉分页走 /api/listings —— 两批数据
      // 天然重叠（同一批商品在不同排序下的切片）。直接 concat 就会出现重复 id，
      // wx:key 冲突 → 列表复用错节点，表现是「图不刷新、几张卡显示同一件商品」，
      // 控制台刷 Do not set same key "xx" in wx:key（2026-12-01 反馈，从个位数涨到 59 条）。
      // 按 id 去重后再拼，重复的丢掉、新的按原顺序追加。
      const seen = Object.create(null);
      this.data.feed.forEach(function (x) { seen[x.id] = 1; });
      const add = more.filter(function (x) {
        if (seen[x.id]) return false;
        seen[x.id] = 1;
        return true;
      });
      this.setData({
        feed: this.data.feed.concat(add),
        page: p,
        hasMore: !!res.hasMore,
        loadingMore: false
      });
    } catch (e) {
      this.setData({ loadingMore: false });
    }
  },

  onSearchTap() { wx.navigateTo({ url: '/pages/zone/zone?focus=1' }); },

  onSearchConfirm(e) {
    const kw = (e.detail.value || '').trim();
    if (!kw) return;
    wx.navigateTo({ url: '/pages/zone/zone?keyword=' + encodeURIComponent(kw) });
  },

  goZone(e) {
    wx.navigateTo({ url: '/pages/zone/zone?zone=' + e.currentTarget.dataset.zone });
  },

  /** 金刚区「客服反馈」：直接进 AI 客服（小校助手）会话 */
  goService() {
    if (!app.guard()) return;
    app.openChat({});
  },

  goDetail(e) {
    wx.navigateTo({ url: '/pages/detail/detail?id=' + e.currentTarget.dataset.id });
  },

  /**
   * 封面加载失败：换一次 URL 重新挂载，仍失败才显示「图片加载失败」。
   *
   * 首页原来只写 lazy-load。云函数返回的是带签名的 https 地址，
   * lazy-load 在模拟器/真机上偶尔不触发，或首次解码失败，
   * 结果就是 .wf-img 的背景色 #F1F5F1 一块纯灰 ——
   * 用户分不清「这件没图」和「图没加载出来」。与 zone 页同一处理口径。
   */
  onCoverError(e) {
    const ds = e.currentTarget.dataset;
    const i = Number(ds.index);
    const key = ds.list === 'feed' ? 'feed' : 'recList';
    const item = (this.data[key] || [])[i];
    if (!item) return;
    if (item.retried) {
      const patch = {};
      patch[key + '[' + i + '].imgFail'] = true;
      this.setData(patch);
      return;
    }
    const patch2 = {};
    patch2[key + '[' + i + '].retried'] = true;
    this.setData(patch2);
    const url = item.cover;
    const self = this;
    setTimeout(function () {
      const a = {};
      a[key + '[' + i + '].cover'] = '';
      self.setData(a, function () {
        const b = {};
        b[key + '[' + i + '].cover'] = url;
        self.setData(b);
      });
    }, 300);
  },

  /**
   * 手动关掉公告横幅（点横幅右侧的 ×）。
   *
   * 只影响横幅，**不动 noticeOpen** —— 用户还没点开弹窗，关横幅不代表要关弹窗。
   * 记的是公告 id：换一条新公告横幅还会回来；退出小程序重进也会回来
   * （data 回到初始值，storage 里只有「不再提示」的 noticeMutedId）。
   */
  closeNotice() {
    const n = this.data.notice;
    this.setData({ noticeBannerClosedId: (n && n.id) ? n.id : '' });
  },

  /**
   * 点公告 → **弹窗显示正文**（不跳页）。
   *
   * 演进过程：原来是 `bindtap="goCircle"`（跳校园圈子，与公告完全无关）；
   * 改成公告详情页后用户明确反馈「公告弹个窗显示就好了，为什么要跳转」——
   * 公告就是一条短消息，弹窗看完关掉是最轻的做法。
   * 正文已随 `/api/home` 整条下发，不需要额外请求（也就不依赖新接口是否已部署）。
   */
  openNotice() {
    if (!this.data.notice) return;
    this.setData({ noticeOpen: true });
    // 遮罩盖不住自定义 tabBar，只能压住它，否则用户能点底部 tab 跳走
    app.setTabBarMasked(true, '/pages/index/index');
    this.measureNoticeBody();
  },

  /**
   * 关掉公告弹窗（点遮罩 / 关闭按钮 / 「我知道了」）。
   *
   * ⚠️ 必须同时把 noticeClosed 置 true：
   *   maybeAutoNotice 的判重只看 noticeClosed，若这里只清 noticeOpen，
   *   用户切到别的 tab 再回首页时，onShow -> loadAll -> maybeAutoNotice
   *   会认为「还没弹过」，公告就一次次重弹（实测反馈：每次点回首页都弹）。
   *   语义上：用户主动关掉 = 本次会话不再自动打扰。
   *   永久静音是另一件事，走 muteNotice()（写 storage 记公告 id）。
   *
   * ⚠️ 这里**不许碰 noticeBannerClosedId**：关弹窗不代表用户想收起横幅。
   *   横幅的显隐只看 noticeMuted 与 noticeBannerClosedId，两者都与本方法无关。
   */
  closeNoticePopup() {
    this.setData({ noticeOpen: false, noticeClosed: true, npBodyH: 0 });
    app.setTabBarMasked(false);
  },

  /**
   * 量公告正文实际高度，下发 npBodyH 给 scroll-view 当 height。
   *
   * 为什么必须用 JS 量：微信 scroll-view 的 scroll-y 只在 **height 确定** 时生效，
   * 只写 max-height（原实现是 44vh）完全不滚，长公告直接被裁掉 —— 实测确认。
   * 而固定一个死高度又会让短公告下方留一大块空白，所以取
   * 「内容高度」与「屏幕上限」的较小值：短的自适应，长的封顶后可滚。
   *
   * 用 selectorQuery 量真实渲染高度（不靠字数估算），中文/英文/换行混排都准。
   */
  measureNoticeBody() {
    wx.nextTick(() => {
      this.createSelectorQuery()
        .select('.np-content')
        .boundingClientRect((rect) => {
          if (!rect || !rect.height) return;
          const sys = wx.getSystemInfoSync();
          // 上限 46vh（与 wxss 里 .np-body 的兜底值保持一致），
          // 再留出弹窗头部/按钮占位，避免整个弹窗超过屏幕
          const cap = Math.floor(sys.windowHeight * 0.46);
          const h = Math.min(Math.ceil(rect.height), cap);
          this.setData({ npBodyH: h });
        })
        .exec();
    });
  },

  /* ---------------- 公告自动弹出 / 不再提示 ---------------- */

  /**
   * 打开小程序自动弹一次公告。
   *
   * 判重靠 storage 里记的**公告 id**（不是布尔值）：运营换一条新公告仍会弹，
   * 同一公告被「不再提示」过就不再弹 —— 否则以后所有公告都触达不到用户。
   *
   * 与说明弹窗互斥：说明没关时不叠加，先记 pending，
   * 等说明关掉再补弹（见 _flushPendingNotice）。
   *
   * ⚠️ 必须判「首页此刻是否可见」（_visible）：
   *   /api/home 是异步的，用户可能在接口回来前就切到别的 tab。
   *   那时若照样 setData(noticeOpen) 并压 tabBar，弹窗挂在已隐藏的首页上，
   *   用户只看到当前页 tabBar 变灰点不动 —— 既关不掉也切不走，直接卡死。
   *   所以不可见时只记 pending，等 onShow 再补弹。
   */
  maybeAutoNotice() {
    const n = this.data.notice;
    if (!n || !n.id) return;
    if (this.data.noticeClosed) return;
    // 已经弹着了：onShow 补弹 与 loadAll 回来的自动弹可能撞在一起，
    // 这里挡一次，避免重复 setData + 重复量高度
    if (this.data.noticeOpen) return;
    // 说明弹窗（原生模态）正开着 → 排队，别让两个弹层叠在一起
    if (this._introShowing) { this._noticePending = true; return; }
    // 首页不在前台 → 排队，别把弹窗弹到隐藏页上
    if (!this._visible) { this._noticePending = true; return; }
    if (wx.getStorageSync(NOTICE_MUTED_KEY) === n.id) {
      this.applyNoticeMuted();
      this.setData({ noticeClosed: true });
      return;
    }
    this.setData({ noticeOpen: true });
    app.setTabBarMasked(true, '/pages/index/index');
    this.measureNoticeBody();
  },

  /**
   * 「不再提示」：记这条公告的 id，横幅一起收起来（用户明确表示不想再看到它）。
   * 换个公告（id 不同）还会再弹、横幅也会再回来。
   */
  muteNotice() {
    const n = this.data.notice;
    if (n && n.id) wx.setStorageSync(NOTICE_MUTED_KEY, n.id);
    this.applyNoticeMuted();
    this.setData({ noticeOpen: false, noticeClosed: true, npBodyH: 0 });
    app.setTabBarMasked(false);
  },

  /**
   * 按 storage 里记的被静音公告 id，同步 noticeMuted。
   * 放在数据回来之后（loadAll）和页面创建时都跑一次，保证横幅显隐与存储一致。
   */
  applyNoticeMuted() {
    const n = this.data.notice;
    const muted = !!(n && n.id && wx.getStorageSync(NOTICE_MUTED_KEY) === n.id);
    if (muted !== this.data.noticeMuted) this.setData({ noticeMuted: muted });
  },

  /** 空函数：挂在弹窗内容上阻止冒泡（点正文不应关掉弹窗） */
  noop() {},

  /* ---------------- 首次进入说明弹窗（独立于公告） ---------------- */

  /**
   * 打开小程序就弹一次应用说明。
   *
   * ⚠️ 用 wx.showModal 而不是自绘弹窗：
   *   app.json 里 tabBar.custom = true，自定义 tabBar 是独立于页面渲染树的组件
   *   （custom-tab-bar 的 z-index: 200），页面里任何 position:fixed 遮罩都压不住它，
   *   用户能直接点底部 tab 跳走 —— 实测确认过。
   *   只有原生模态弹窗能盖住 tabBar，且点蒙层无响应，必须点按钮才关。
   *
   * 为什么挂在 onLoad 而不是 onShow：index 是 tabBar 页，onShow 每次切回首页都触发。
   * globalData.introShown 兜住同一次冷启动里的重复调用。
   */
  maybeIntro() {
    if (app.globalData.introShown) return;
    if (wx.getStorageSync(INTRO_MUTED_KEY)) return;
    app.globalData.introShown = true;
    this._introShowing = true;
    wx.showModal({
      title: '关于本小程序',
      content: '本程序为第九届传智杯 AI 小程序赛道参赛作品，供校内同学发布与查询学习、生活信息使用。当前为内部体验阶段，未对外运营。\n\n所有内容由用户自行发布，平台提供展示与沟通工具，物品交接与价格由双方自行约定。',
      confirmText: '我知道了',
      cancelText: '不再提示',
      showCancel: true,
      confirmColor: '#1FA45B',
      cancelColor: '#929AA5',
      success: (r) => {
        // 「不再提示」= 点取消：写独立 key，永久静音说明（不动公告的 noticeMutedId）
        if (r.cancel) wx.setStorageSync(INTRO_MUTED_KEY, 1);
      },
      complete: () => {
        this._introShowing = false;
        this._flushPendingNotice();
      }
    });
  },

  /** 关掉说明后，把排队中的公告补弹出来（说明先弹、公告后弹，不叠加） */
  _flushPendingNotice() {
    if (!this._noticePending) return;
    this._noticePending = false;
    this.maybeAutoNotice();
  },

  goTopic(e) {
    wx.navigateTo({ url: '/pages/circle-detail/circle-detail?topic=' + encodeURIComponent(e.currentTarget.dataset.name) });
  },

  /**
   * 点推荐标签 → 看**带该标签的商品**（不是帖子）。
   *
   * ⚠️ 原来这里绑的是 goTopic（话题聚合页，看到的是圈子里的帖子）。
   *   用户 2026-11-30 反馈：「这是商品页，标签也是商品的标签，点进去应该看到商品」。
   *   recTags 本身取自用户浏览/收藏过的 listing.tags，语义就是商品标签，
   *   跳去帖子页是接错了线。
   *   走 zone 页并带 tag 参数，列表接口按 tags 精确匹配筛选。
   */
  goTag(e) {
    const t = String(e.currentTarget.dataset.name || '').trim();
    if (!t) return;
    wx.navigateTo({ url: '/pages/zone/zone?tag=' + encodeURIComponent(t) });
  },

  /* 推荐标签行右缘渐隐的开关：滑到最右收掉，往回滑再放出来。
     不用 scrolltolower —— 它在部分基础库的横滑视图里不触发，
     直接量「内容宽 − 可视宽」更可靠。 */
  measureRtMax() {
    setTimeout(() => {
      wx.createSelectorQuery().in(this)
        .select('.rt-scroll').boundingClientRect()
        .select('.rt-scroll').scrollOffset()
        .exec((res) => {
          const box = res && res[0];
          const off = res && res[1];
          if (!box || !off) return;
          this._rtMax = Math.max(0, (off.scrollWidth || 0) - box.width);
          const atEnd = (off.scrollLeft || 0) >= this._rtMax - 2;
          if (atEnd !== this.data.rtAtEnd) this.setData({ rtAtEnd: atEnd });
        });
    }, 80);
  },

  onRtScroll(e) {
    if (this._rtMax == null) return;
    const atEnd = e.detail.scrollLeft >= this._rtMax - 2;
    if (atEnd !== this.data.rtAtEnd) this.setData({ rtAtEnd: atEnd });
  },

  goPost(e) {
    wx.navigateTo({ url: '/pages/post-detail/post-detail?id=' + e.currentTarget.dataset.id });
  },

  /** 点热帖里的头像/昵称 → 作者主页 */
  goUser(e) {
    const id = Number(e.currentTarget.dataset.id || 0);
    if (!id) return;
    wx.navigateTo({ url: '/pages/user/user?id=' + id });
  },

  /* ---------- 特色入口 ---------- */
  goWall() { wx.navigateTo({ url: '/pages/wall/wall' }); },
  goResource() { wx.navigateTo({ url: '/pages/resource/resource' }); },
  goMyGroups() {
    if (!app.guard()) return;
    wx.navigateTo({ url: '/pages/my-groups/my-groups' });
  },
  goPublish() {
    if (!app.guard()) return;
    wx.navigateTo({ url: '/pages/publish/publish' });
  },
  goCircle() { wx.switchTab({ url: '/pages/circle/circle' }); },

  /**
   * 换一批推荐
   *
   * 三条关键规则（缺一就会出现"点了没反应"）：
   *  1) exclude 传「累计已展示的全部 id」，不只是上一批。
   *     只传上一批的话，换到第 3 批时第 1 批的商品又会被捞回来。
   *  2) seed 自增，让同一档位内的顺序重新打散。
   *  3) 剩余新面孔不足半批时，把累计收缩成「只排除当前这一批」再继续 ——
   *     即开始新一轮循环。注意不能直接把累计清成空数组：
   *     那样会又弹回分数最高的那批老商品，视觉上等于没换。
   */
  async refreshRecommend() {
    if (this.data.recRefreshing) return;

    const prev = (this.data.recList || []).map((x) => x.id).filter(Boolean);
    const prevKey = prev.join(',');
    const seen = this.data.recSeen || [];

    // 剩不到半批新面孔 → 开始新一轮：只排除当前屏幕上的这批，保证换出来的是全新一屏
    const exhausted = prev.length > 0 && this.data.recUnseen < Math.ceil(prev.length / 2);
    const nextSeen = exhausted
      ? prev
      : seen.concat(prev.filter((id) => seen.indexOf(id) === -1));

    const nextSeed = (this.data.recSeed || 0) + 1;
    this.setData({ recRefreshing: true, recSeed: nextSeed, recSeen: nextSeen });
    wx.showToast({
      title: exhausted ? '已看完全部，重新为你推荐' : '正在换一批',
      icon: 'none',
      duration: 800
    });

    // 显式传 seed/seen，保证这次请求用的就是刚算出来的值
    await this.fetchRecommend(nextSeed, nextSeen, true);
    this.setData({ recRefreshing: false });

    // 换完还是同一批（候选确实太少）→ 明确告知，避免用户以为按钮坏了
    const nowKey = (this.data.recList || []).map((x) => x.id).join(',');
    if (!exhausted && nowKey && nowKey === prevKey) {
      wx.showToast({ title: '推荐就这么多啦，稍后再来', icon: 'none', duration: 1200 });
    }
  },

  onShareAppMessage() {
    return { title: '科贸小鱼 · 校园信息 / 代跑 / 拼单 / 校园墙', path: '/pages/index/index' };
  }
});
