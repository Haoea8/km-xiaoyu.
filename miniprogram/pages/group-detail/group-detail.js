/**
 * 拼团详情：进度 + 成员 + 邀请 + 参团
 */
const app = getApp();
const api = require('../../utils/api');
const util = require('../../utils/util');

Page({
  data: {
    id: 0,
    loading: true,
    /** 加载失败态：为 true 时渲染「重试」卡片，而不是直接弹回上一页 */
    loadFail: false,
    group: null,
    listing: null,
    cover: '',
    priceText: '0',
    members: [],
    percent: 0,
    isMine: false,
    minePaid: false,
    canJoin: false,
    myOrderId: null
  },

  onLoad(opts) {
    this.setData({ id: Number(opts.id || 0) });
    this.fetch();
  },

  onShow() {
    if (this.data.loading) return;
    this.fetch();
  },

  onPullDownRefresh() { this.fetch().then(() => wx.stopPullDownRefresh()); },

  async fetch() {
    if (!this.data.id) return;
    try {
      const res = await api.get('/api/groupbuy/' + this.data.id);
      const g = res.group;
      const l = g.listing || {};
      const percent = Math.min(100, Math.round((g.paidCount / Math.max(1, g.targetCount)) * 100));
      this.setData({
        group: g,
        listing: l,
        cover: api.abs(l.image || ''),
        priceText: util.fmtPrice(l.price || 0),
        members: (g.members || []).map((m) => Object.assign(m, { avatar: api.abs(m.avatar) })),
        percent,
        isMine: g.isMine,
        minePaid: g.minePaid,
        myOrderId: g.myOrderId,
        canJoin: g.status === 'open' && !g.isMine,
        loading: false,
        loadFail: false
      });
    } catch (e) {
      /**
       * 加载失败 → **停在重试卡上**，不再 setTimeout 弹回上一页。
       *
       * 原来这里 900ms 后自动 `wx.navigateBack()`，用户看到的是：
       * 点「拼单详情」→ 页面闪一下 → 又回到原来的页面。
       * 没有任何提示，**看起来就像自己手滑了没点进去**，只会反复再点。
       * 网络抖一下就永久失去这一页，是很伤的交互。
       *
       * 现在：明确告诉他没加载出来，给一个「重新加载」入口，页面留在原地。
       */
      this.setData({ loading: false, loadFail: true });
    }
  },

  /** 重试卡上点「重新加载」 */
  onRetry() {
    this.setData({ loading: true, loadFail: false });
    this.fetch();
  },

  /** 重试卡上的次要出口：确认后自己返回（现在返回是用户主动点的，不再是自动弹走） */
  onBack() {
    wx.navigateBack({
      // 直接扫这个页面进来的没有上一页 → 退回首页，不能点了没反应
      fail: () => wx.switchTab({ url: '/pages/index/index' })
    });
  },

  async onJoin() {
    if (!app.guard()) return;
    const l = this.data.listing;
    if (!l) return;
    try {
      const res = await api.post('/api/groupbuy/join', { listingId: l.id, qty: 1 }, { loading: '占位中' });
      wx.showToast({ title: res.tip || '已加入', icon: 'none', duration: 1500 });
      setTimeout(() => {
        wx.navigateTo({ url: '/pages/order-confirm/order-confirm?listingId=' + l.id + '&qty=1&orderId=' + res.orderId + '&group=1' });
      }, 800);
    } catch (e) { /* 已提示 */ }
  },

  onPay() {
    if (!this.data.myOrderId) return;
    wx.navigateTo({ url: '/pages/order-detail/order-detail?id=' + this.data.myOrderId });
  },

  onQuit() {
    wx.showModal({
      title: '退出拼单',
      content: '退出后你将失去这个位置，确定继续？',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await api.post('/api/groupbuy/' + this.data.id + '/quit', {}, { loading: true });
          wx.showToast({ title: '已退出拼单', icon: 'none' });
          this.fetch();
        } catch (e) { /* 已提示 */ }
      }
    });
  },

  goListing() {
    if (!this.data.listing) return;
    wx.navigateTo({ url: '/pages/detail/detail?id=' + this.data.listing.id });
  },

  goUser(e) {
    const uid = Number(e.currentTarget.dataset.uid || 0);
    if (!uid) return;
    if (uid === (app.globalData.user && app.globalData.user.id)) return;
    wx.navigateTo({ url: '/pages/user/user?id=' + uid });
  },

  copyTip() {
    const g = this.data.group;
    if (!g) return;
    const text = '快来和我一起拼「' + (this.data.listing ? this.data.listing.title : '') + '」，还差 ' + g.needCount + ' 人满员！';
    wx.setClipboardData({ data: text, success: () => wx.showToast({ title: '文案已复制', icon: 'none' }) });
  },

  onShareAppMessage() {
    const g = this.data.group || {};
    return {
      title: '还差 ' + (g.needCount || 0) + ' 人满员！' + (this.data.listing ? this.data.listing.title : ''),
      path: '/pages/group-detail/group-detail?id=' + g.id,
      imageUrl: this.data.cover
    };
  }
});
