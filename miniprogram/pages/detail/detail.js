const app = getApp();
const api = require('../../utils/api');
const util = require('../../utils/util');
const { ZONE_MAP, TRADE_MODES, REPORT_REASONS } = require('../../utils/const');

Page({
  data: {
    statusBar: 20,
    id: 0,
    loading: true,
    listing: null,
    related: [],
    images: [],
    /** 每张图是否加载失败（下标对齐 images），失败就退成占位块 */
    imgFail: [],
    current: 1,
    priceText: '0',
    oldPriceText: '',
    zone: null,
    modeText: '',
    fav: false,
    want: false,
    isMine: false,
    /**
     * 点按回弹的类名（空 / "pop1" / "pop2" 三态）。
     *
     * 为什么不是一个布尔开关：小程序渲染层会把同一帧内的两次 setData 合并，
     * 「先置 false 再置 true」很可能被合成一次更新 —— 类名从头到尾没变，
     * 动画不重播，表现就是「点第一下会弹、点第二下没反应」。
     * 所以每次点击在 pop1 / pop2 之间交替：animation-name 变了，必然重新起播。
     */
    popFav: '',
    popWant: '',
    popReport: '',
    seller: null,

    /** 底部主按钮：文案与禁用态由「商品状态 + 是否已被他人拍下」共同决定 */
    buyText: '我要预约',
    buyDisabled: false,

    /** 拼团 */
    isGroup: false,
    groups: [],
    targetCount: 0,
    autoTip: '',
    matchableId: null,

    /**
     * 详情页估价「帮你看值不值」。
     * 手动触发而非自动请求：详情页是最高频页面，自动发起会让每次进详情都多一次
     * AI 请求（无 Key 时也要跑检索），既费配额又拖慢首屏。
     */
    worth: null,        // { verdict, verdictText, median, priceRange, aheadOf, total, peers, source }
    worthLoading: false,
    worthErr: '',
    /** 同类在售明细（比价样本），单独存一份：结论为 unknown 时也可能有 1~2 件可看 */
    worthPeers: [],
    /** 同类在售明细半屏弹层 */
    peersOpen: false
  },

  onLoad(opts) {
    this.setData({ statusBar: app.globalData.statusBarHeight, id: Number(opts.id || 0) });
    this.fetch();
  },

  onShow() {
    if (this.data.loading) return;
    this.fetch();
  },

  async fetch() {
    if (!this.data.id) return;
    try {
      const res = await api.get('/api/listings/' + this.data.id);
      const l = res.listing;
      const zone = ZONE_MAP[l.zone] || null;
      // 拍下即锁：`lock` 由服务端给出（存在未完成订单时非空）
      //   lock.mine === false            → 别人拍的，按钮禁用并说明原因
      //   lock.mine === true 且 pending  → 我拍的但还没付款，按钮照常可用（去复用我那笔单）
      //   lock.mine === true 且非 pending → 我已经买过了，不能再买
      //     （原来没区分这一种：已付款后按钮仍显示「立即购买」、点进去才被服务端拒绝，
      //      提示还是「该宝贝已被你拍下，暂时无法购买」—— 自己拍的却说无法购买，自相矛盾）
      const lock = l.lock || null;
      const takenByOther = !!(lock && !lock.mine);
      const myPending = !!(lock && lock.mine && lock.status === 'pending');
      const myBought = !!(lock && lock.mine && lock.status !== 'pending');
      const buyText = l.status === 'sold' ? '已卖出'
        : l.status === 'off' ? '已下架'
          : takenByOther ? (l.tradeMode === 'group' ? '已满员' : '已被预约')
            : myBought ? '已预约'
              : (l.tradeMode === 'group' ? '参与拼单' : '我要预约');
      this.setData({
        listing: l,
        images: (l.images || []).map((i) => api.abs(i)),
        imgFail: [],
        priceText: util.fmtPrice(l.price),
        oldPriceText: l.originalPrice > l.price ? util.fmtPrice(l.originalPrice) : '',
        zone,
        modeText: TRADE_MODES[l.tradeMode] || '',
        fav: !!l.isFavorite,
        want: !!l.isWanted,
        isMine: !!l.isMine,
        // 卖家头像要转成云存储路径。
        // 种子里存的是 /static/avatars/a04.jpg 这种相对路径，
        // 不转换的话 image 会把它当相对路径请求（http://127.0.0.1:xxx/__pageframe__/static/...）
        // 从而报「Failed to load image」且头像显示空白。
        seller: l.seller ? Object.assign({}, l.seller, { avatar: api.abs(l.seller.avatar) }) : null,
        isGroup: l.tradeMode === 'group',
        // 已卖掉：商品售出，或已经被别人拍下（含未付款）
      isSoldOut: l.status === 'sold' || (lock && !lock.mine),
      buyText,
        buyDisabled: l.status !== 'on' || takenByOther || myBought,
        related: (res.related || []).map((r) => Object.assign(r, {
          cover: api.abs((r.images && r.images[0]) || ''),
          priceText: util.fmtPrice(r.price)
        })),
        loading: false
      });
      if (l.tradeMode === 'group') this.loadGroups();
    } catch (e) {
      this.setData({ loading: false });
    }
  },

  /** 拼团信息 */
  async loadGroups() {
    try {
      const res = await api.get('/api/groupbuy/listing/' + this.data.id, null, { silent: true });
      this.setData({
        groups: (res.list || []).map((g) => Object.assign(g, {
          members: (g.members || []).map((m) => Object.assign(m, { avatar: api.abs(m.avatar) }))
        })),
        targetCount: res.targetCount || 0,
        autoTip: res.autoTip || '',
        matchableId: res.matchableId || null
      });
    } catch (e) { /* 忽略 */ }
  },

  onSwiperChange(e) { this.setData({ current: e.detail.current + 1 }); },

  /**
   * 帮你看值不值。
   *
   * 只在商品在售时可用（已售出/已下架的比价没有意义）。
   * 失败不弹错误提示：这是附加信息，不阻塞主流程，只在卡片内显示一行说明。
   */
  /** 大图加载失败：只把这一张标成失败，其它张不受影响 */
  onImgErr(e) {
    const i = Number(e.currentTarget.dataset.index);
    if (!(i >= 0) || this.data.imgFail[i]) return;
    const next = this.data.imgFail.slice();
    next[i] = true;
    this.setData({ imgFail: next });
  },

  async onWorth() {
    if (this.data.worthLoading) return;
    const l = this.data.listing;
    // 没标价的（招领/寻物/换物）不比价：样本算的是价格位置，0 元没有意义
    if (!l || l.status !== 'on' || !(Number(l.price) > 0)) return;

    this.setData({ worthLoading: true, worthErr: '' });
    try {
      const res = await api.post('/api/ai/worth', { id: this.data.id }, { silent: true });
      // 样本明细的封面要过一遍 api.abs：库里可能是 /static/x.jpg 或 cloud://，
      // 不转的话 image 会按相对路径请求，加载失败显示空白。
      const peers = ((res && res.peers) || []).map((x) => Object.assign({}, x, {
        cover: x.cover ? api.abs(x.cover) : ''
      }));
      // 后端已保证 verdict 由样本算出；这里只做展示兜底
      if (!res || !res.verdict || res.verdict === 'unknown') {
        this.setData({
          worthLoading: false,
          worthErr: res && res.verdictText ? res.verdictText : '暂无同类在售，无法比价',
          // 样本不足也可能有 1~2 件，仍然让用户点进去看一眼
          worthPeers: peers
        });
        return;
      }
      this.setData({ worth: res, worthPeers: peers, worthLoading: false });
    } catch (e) {
      this.setData({ worthLoading: false, worthErr: '比价暂时不可用，稍后再试' });
    }
  },

  /** 打开「同类在售」明细 */
  onPeers() {
    if (!this.data.worthPeers.length) return;
    this.setData({ peersOpen: true });
  },

  closePeers() {
    this.setData({ peersOpen: false });
  },

  /** 点明细条目：跳到那件商品的详情页 */
  goPeer(e) {
    const id = Number(e.currentTarget.dataset.id || 0);
    if (!id) return;
    this.setData({ peersOpen: false });
    wx.navigateTo({ url: '/pages/detail/detail?id=' + id });
  },

  /** 弹层打开时锁住背景滚动 */
  noop() {},

  previewImage(e) {
    const idx = e.currentTarget.dataset.index || 0;
    wx.previewImage({ current: this.data.images[idx], urls: this.data.images });
  },

  /**
   * 触发一次点按回弹。
   *
   * @param {string} key data 里的三态字段名（popFav / popWant / popReport）
   *
   * 在 pop1 / pop2 之间交替。两个 keyframes 内容完全一样，但 animation-name
   * 不同 —— 只要名字变了，CSS 就一定重新起播，一次 setData 就够。
   * 「先置 false 再置 true」那种做法不保险：渲染层会把同一帧的两次 setData
   * 合并，类名等于没变，动画不动（开发者工具里最容易撞上）。
   */
  bump(key) {
    this.setData({ [key]: this.data[key] === 'pop1' ? 'pop2' : 'pop1' });
  },

  async onFav() {
    if (!app.guard()) return;
    this.bump('popFav');
    try {
      const res = await api.post('/api/favorites/toggle', { targetType: 'listing', targetId: this.data.id });
      this.setData({ fav: !!res.favorited });
      wx.showToast({ title: res.favorited ? '已收藏' : '已取消收藏', icon: 'none' });
    } catch (e) { /* 已提示 */ }
  },

  async onWant() {
    if (!app.guard()) return;
    if (this.data.isMine) return wx.showToast({ title: '这是你发布的商品', icon: 'none' });
    this.bump('popWant');
    try {
      const res = await api.post('/api/listings/' + this.data.id + '/want', {});
      this.setData({ want: !!res.wanted, 'listing.wantCount': res.wantCount });
      wx.showToast({ title: res.wanted ? '已标记想要' : '已取消', icon: 'none' });
    } catch (e) { /* 已提示 */ }
  },

  onChat() {
    if (!app.guard()) return;
    if (this.data.isMine) return wx.showToast({ title: '不能和自己聊天哦', icon: 'none' });
    app.openChat({ listingId: this.data.id, sendCard: true });
  },

  /** 立即购买（普通商品） */
  onBuy() {
    if (!app.guard()) return;
    const l = this.data.listing;
    if (!l) return;
    if (l.isMine) return wx.showToast({ title: '不能购买自己的商品', icon: 'none' });
    if (l.status !== 'on') return wx.showToast({ title: '该宝贝已下架或已售出', icon: 'none' });
    // lock 由服务端给出（存在未完成订单时非空）。
    // 按钮已是禁用样式，这里兜住「直接点进来」的情况，并把话说明白 ——
    // 关键是**自己拍下的两种情况要分开**：
    const lock = l.lock;
    if (lock) {
      if (!lock.mine) {
        return wx.showToast({
          title: lock.status === 'pending' ? '这件宝贝已经被拍下了，暂时买不到' : '这件宝贝已经卖掉了',
          icon: 'none', duration: 2200
        });
      }
      if (lock.status !== 'pending') {
        // 我已付款/待发货/已完成 → 已经买过了，别再说「无法购买」让人困惑
        return wx.showToast({
          title: '你已经拍下过这件商品了，可在「我的订单」查看进度',
          icon: 'none', duration: 2400
        });
      }
      // 我拍下但还没付款 → 去那笔订单继续付款（不再重复建单）
      return wx.navigateTo({ url: '/pages/order-detail/order-detail?id=' + lock.orderId });
    }
    wx.navigateTo({ url: '/pages/order-confirm/order-confirm?listingId=' + l.id + '&qty=1' });
  },

  /** 参加拼团（自动匹配） */
  async onJoinGroup() {
    if (!app.guard()) return;
    const l = this.data.listing;
    if (!l) return;
    if (l.isMine) return wx.showToast({ title: '不能参与自己发布的拼单', icon: 'none' });
    try {
      const res = await api.post('/api/groupbuy/join', { listingId: l.id, qty: 1 }, { loading: '匹配拼单中' });
      wx.showToast({ title: res.tip || '已加入拼单', icon: 'none', duration: 1600 });
      setTimeout(() => {
        wx.navigateTo({ url: '/pages/order-confirm/order-confirm?listingId=' + l.id + '&qty=1&orderId=' + res.orderId + '&group=1' });
      }, 900);
    } catch (e) { /* 已提示 */ }
  },

  goGroup(e) {
    wx.navigateTo({ url: '/pages/group-detail/group-detail?id=' + e.currentTarget.dataset.id });
  },

  goSeller() {
    const s = this.data.seller;
    if (!s) return;
    if (s.isAI) return app.openChat({ peerId: s.id });
    wx.navigateTo({ url: '/pages/user/user?id=' + s.id });
  },

  goRelated(e) {
    wx.navigateTo({ url: '/pages/detail/detail?id=' + e.currentTarget.dataset.id });
  },

  onReport() {
    if (!app.guard()) return;
    // 只回弹，不改颜色/换字符：举报是一次性动作，图标本身的语义不该变
    this.bump('popReport');
    wx.showActionSheet({
      itemList: REPORT_REASONS,
      success: async (r) => {
        try {
          await api.post('/api/reports', {
            targetType: 'listing', targetId: this.data.id,
            reason: REPORT_REASONS[r.tapIndex], detail: ''
          });
          wx.showToast({ title: '举报已提交，我们会尽快处理', icon: 'none' });
        } catch (e) { /* 已提示 */ }
      },
      // 必须写 fail：否则一旦调用失败（例如 itemList 超限）界面毫无反应，
      // 排查时只能靠猜。取消/点蒙层也会走 fail，要排掉，别误报成错误。
      fail: (res) => {
        const msg = (res && res.errMsg) || '';
        if (/cancel/i.test(msg)) return;
        wx.showToast({ title: '打开举报选项失败，请重试', icon: 'none' });
      }
    });
  },

  onManage() {
    const l = this.data.listing;
    if (!l) return;
    const isOn = l.status === 'on';
    wx.showActionSheet({
      itemList: [isOn ? '下架该宝贝' : '重新上架', '删除该宝贝'],
      success: async (r) => {
        try {
          if (r.tapIndex === 0) {
            await api.patch('/api/listings/' + l.id, { status: isOn ? 'off' : 'on' }, { loading: true });
            wx.showToast({ title: isOn ? '已下架' : '已上架', icon: 'none' });
          } else {
            await api.del('/api/listings/' + l.id, {}, { loading: true });
            wx.showToast({ title: '已删除', icon: 'none' });
            setTimeout(() => wx.navigateBack(), 600);
            return;
          }
          this.fetch();
        } catch (e) { /* 已提示 */ }
      }
    });
  },

  goZone() {
    if (!this.data.zone) return;
    wx.navigateTo({ url: '/pages/zone/zone?zone=' + this.data.zone.code });
  },

  onShareAppMessage() {
    const l = this.data.listing || {};
    return {
      title: this.data.isGroup
        ? '【拼单】' + l.title + ' 还差 ' + Math.max(0, this.data.targetCount - this.data.groups.reduce((s, g) => s + (g.paidCount || 0), 0)) + ' 人满员'
        : (l.title || '科贸小鱼好物'),
      path: '/pages/detail/detail?id=' + l.id,
      imageUrl: this.data.images[0] || ''
    };
  }
});
