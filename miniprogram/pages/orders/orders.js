/**
 * 我的订单：买家 / 卖家双视角 + 状态筛选
 */
const app = getApp();
const api = require('../../utils/api');
const util = require('../../utils/util');
const { ORDER_STATUS } = require('../../utils/const');

/** 倒计时进入「快超时」的阈值：最后 5 分钟标红 */
const URGENT_MS = 5 * 60 * 1000;

const ROLE_TABS = [
  { key: 'buyer', label: '我买到的' },
  { key: 'seller', label: '我卖出的' }
];

const STATUS_TABS = [
  { key: 'all', label: '全部' },
  { key: 'ongoing', label: '进行中' },
  { key: 'pending', label: '待确认' },
  { key: 'paid', label: '待交付' },
  { key: 'shipped', label: '待完成' },
  { key: 'refunding', label: '处理中' },
  { key: 'done', label: '已完成' },
  // 第 8 个：用户主动取消 + 超时自动关闭都归到这里（后端 status 透传过滤，无需改接口）
  { key: 'canceled', label: '已取消' }
];

/** 每个状态下的操作按钮（按角色） */
function actionsOf(o, role) {
  // 以订单上的真实角色为准：tab 只是筛选器，混进买家单时不能按 tab 判断
  const isBuyer = (o && o.isBuyer !== undefined) ? !!o.isBuyer : role === 'buyer';
  const acts = [];
  if (o.status === 'pending') {
    acts.push({ act: 'cancel', label: '取消订单', ghost: true });
    if (isBuyer) acts.push({ act: 'pay', label: '确认记录', main: true });
    else acts.push({ act: 'remind', label: '提醒对方确认', main: true });
  } else if (o.status === 'paid') {
    if (isBuyer) {
      acts.push({ act: 'refund', label: '申请退款', ghost: true });
      acts.push({ act: 'remind', label: '提醒交付', main: true });
    } else {
      acts.push({ act: 'refund', label: '处理退款', ghost: true });
      acts.push({ act: 'ship', label: '立即交付', main: true });
    }
  } else if (o.status === 'shipped') {
    if (isBuyer) {
      acts.push({ act: 'refund', label: '申请退款', ghost: true });
      acts.push({ act: 'confirm', label: '确认完成', main: true });
    } else {
      acts.push({ act: 'chat', label: '联系买家', ghost: true });
      // 卖家视角的「待收货」：催买家确认收货（钱才结算）
      acts.push({ act: 'remind', label: '提醒完成', main: true });
    }
  } else if (o.status === 'refunding') {
    if (isBuyer) acts.push({ act: 'chat', label: '联系卖家', ghost: true });
    else {
      acts.push({ act: 'reject', label: '拒绝退款', ghost: true });
      acts.push({ act: 'agree', label: '同意退款', main: true });
    }
  } else if (o.status === 'done' || o.status === 'canceled' || o.status === 'refunded') {
    // 终态：买家能「再次购买」，卖家不该有购买按钮 —— 之前这里不分角色，
    // 卖家在「我卖出的 · 已完成」里看到「再次购买」，点进去还是自己那件商品。
    if (isBuyer) acts.push({ act: 'rebuy', label: '再次购买', ghost: true });
    else acts.push({ act: 'chat', label: '联系买家', ghost: true });
  }
  // 每个状态都保留一个「联系对方」入口（买到的→联系卖家，卖出的→联系买家）
  if (!acts.some((a) => a.act === 'chat')) {
    acts.push({ act: 'chat', label: isBuyer ? '联系卖家' : '联系买家', ghost: true });
  }
  // 主按钮（绿色）永远排最后 → 渲染在最右边（数据层排序，不依赖 CSS order）
  acts.sort((a, b) => (a.main ? 1 : 0) - (b.main ? 1 : 0));

  // 自买自卖的历史测试单没有「对方」：去掉联系入口，换成一个能点的「查看订单」，
  // 避免用户点了看到「不能和自己发起会话」这种莫名其妙的报错。
  if (o.isSelfOrder) {
    const rest = acts.filter((a) => a.act !== 'chat');
    rest.push({ act: 'view', label: '查看订单', ghost: true });
    return rest;
  }
  return acts;
}

/** 对方 userId：订单字段优先，缺失时退回序列化出来的 brief（列表接口可能只给 brief） */
function peerIdOf(o, role) {
  const isBuyer = (o && o.isBuyer !== undefined) ? !!o.isBuyer : role === 'buyer';
  const brief = isBuyer ? o.seller : o.buyer;
  return (isBuyer ? o.sellerId : o.buyerId) || (brief && brief.id) || 0;
}

/**
 * 把剩余毫秒格式化成 mm:ss。
 * 只负责格式，不做任何状态判断 —— 到点该不该关单由后端说了算。
 */
function fmtLeft(left) {
  const total = Math.max(0, Math.floor(left / 1000));
  const mm = Math.floor(total / 60);
  const ss = total % 60;
  return (mm < 10 ? '0' : '') + mm + ':' + (ss < 10 ? '0' : '') + ss;
}

Page({
  data: {
    roleTabs: ROLE_TABS,
    statusTabs: STATUS_TABS,
    role: 'buyer',
    status: 'all',
    loading: true,
    list: []
  },

  onLoad(opts) {
    this.setData({
      role: opts.role === 'seller' ? 'seller' : 'buyer',
      status: opts.status || 'all'
    });
  },

  onShow() {
    if (!app.guard()) { this.setData({ loading: false }); return; }
    this.fetch();
  },

  onHide() { this.stopCountdowns(); },
  onUnload() { this.stopCountdowns(); },

  onPullDownRefresh() { this.fetch().then(() => wx.stopPullDownRefresh()); },

  async fetch() {
    this.setData({ loading: true });
    try {
      const res = await api.get('/api/orders?role=' + this.data.role + '&status=' + this.data.status);
      /**
       * 服务端时间与手机时间的差值。
       * 倒计时一律用「服务端时刻 + 差值」推算，不用手机本地时间直算：
       * 用户把手机时间调快半小时，倒计时不能因此重来一轮。
       */
      const first = (res.items || [])[0];
      const clockSkew = (first && first.serverNow ? first.serverNow : Date.now()) - Date.now();
      this._skew = clockSkew;
      const role = this.data.role;
      const list = (res.items || []).map((o) => {
        const st = ORDER_STATUS[o.status] || { text: o.status, color: '#9AA0A6' };
        const cp = role === 'buyer' ? o.seller : o.buyer;
        return Object.assign(o, {
          cover: api.abs((o.snapshot && o.snapshot.image) || ''),
          priceText: util.fmtMoney(o.snapshot ? o.snapshot.price : 0),
          amountText: util.fmtMoney(o.amount),
          payText: util.fmtMoney(o.payAmount),
          statusText2: st.text,
          statusColor: st.color,
          timeText2: util.fmtTime(o.createdAt),
          // 头像走「字标 + 图片」双层：avatar 为空或链接过期时只显示字标
          counterpart: Object.assign({}, cp || { nickname: '用户' }, {
            avatar: api.abs((cp && cp.avatar) || ''),
            avatarErr: false
          }),
          acts: actionsOf(o, role),
          // 待确认订单的倒计时：初始值在这里就算好，避免进页面先空 1 秒
          countdownText: (o.status === 'pending' && o.expireAt)
            ? fmtLeft(o.expireAt - (Date.now() + clockSkew)) : '',
          countdownUrgent: (o.status === 'pending' && o.expireAt)
            ? (o.expireAt - (Date.now() + clockSkew)) <= URGENT_MS : false
        });
      });
      this.setData({ list, loading: false });
      this.startCountdowns();
    } catch (e) {
      this.stopCountdowns();
      this.setData({ list: [], loading: false });
    }
  },

  /**
   * 列表倒计时：一个定时器驱动所有待确认订单，不做「每单一个 setInterval」。
   *
   * 只在文本真变了才 setData（秒数不变时不动数据），避免每秒把整张列表重刷一遍。
   * 归零只负责重拉列表 —— 真正把订单置为已取消的是后端 sweepStaleOrders，
   * 前端不自己改状态，否则本地改了库里没改，刷新又变回待确认。
   */
  startCountdowns() {
    this.stopCountdowns();
    const tick = () => {
      const list = this.data.list || [];
      const skew = this._skew || 0;
      const now = Date.now();
      const patch = {};
      let dirty = false;
      let expired = false;

      list.forEach((o, i) => {
        if (o.status !== 'pending' || !o.expireAt) return;
        const left = o.expireAt - (now + skew);
        if (left <= 0) { expired = true; return; }
        const text = fmtLeft(left);
        if (text !== o.countdownText) {
          patch['list[' + i + '].countdownText'] = text;
          dirty = true;
        }
        const urgent = left <= URGENT_MS;
        if (urgent !== !!o.countdownUrgent) {
          patch['list[' + i + '].countdownUrgent'] = urgent;
          dirty = true;
        }
      });

      if (dirty) this.setData(patch);
      if (expired && !this._cdRefreshing) {
        this._cdRefreshing = true;
        this.stopCountdowns();
        wx.showToast({ title: '有订单超时已关闭', icon: 'none' });
        this.fetch().then(() => { this._cdRefreshing = false; },
          () => { this._cdRefreshing = false; });
      }
    };

    // 时钟偏移在 fetch 里算好（_skew），这里只取用
    this._cdTimer = setInterval(tick, 1000);
    tick();
  },

  stopCountdowns() {
    if (this._cdTimer) { clearInterval(this._cdTimer); this._cdTimer = null; }
  },

  onRole(e) {
    const role = e.currentTarget.dataset.k;
    if (role === this.data.role) return;
    this.setData({ role, status: 'all' });
    this.fetch();
  },

  onStatus(e) {
    this.setData({ status: e.currentTarget.dataset.k });
    this.fetch();
  },

  goDetail(e) { wx.navigateTo({ url: '/pages/order-detail/order-detail?id=' + e.currentTarget.dataset.id }); },
  goListing(e) { wx.navigateTo({ url: '/pages/detail/detail?id=' + e.currentTarget.dataset.id }); },

  onAction(e) {
    const { act, id } = e.currentTarget.dataset;
    const o = this.data.list.find((x) => x.id === Number(id));
    if (!o) return;
    const map = {
      pay: () => this.pay(o),
      cancel: () => this.cancel(o),
      ship: () => this.ship(o),
      confirm: () => this.confirm(o),
      refund: () => this.refund(o),
      agree: () => this.decide(o, true),
      reject: () => this.decide(o, false),
      remind: () => this.remind(o),
      // ⚠️ 不能传 listingId：后端收到 listingId 会把 peerId 改成商品卖家的 id，
      // 于是「我卖出的 · 联系买家」永远指向自己 → 报「不能和自己发起会话」。
      chat: () => app.openChat({ peerId: peerIdOf(o, this.data.role) }),
      rebuy: () => wx.navigateTo({ url: '/pages/detail/detail?id=' + o.listingId }),
      view: () => this.goDetail({ currentTarget: { dataset: { id: o.id } } })
    };
    if (map[act]) map[act]();
  },

  async pay(o) {
    // 防双击：连点两下会发两次支付请求（服务端也会拦，但先在这里挡住，体验更好）
    if (this.__paying) return wx.showToast({ title: '正在支付，请稍候', icon: 'none' });
    this.__paying = true;
    const unlock = () => { this.__paying = false; };
    try {
      const w = await api.get('/api/wallet', null, { silent: true }).catch(() => ({ balance: 0 }));
      const balance = w.balance || 0;
      await new Promise((resolve) => {
        wx.showActionSheet({
          itemList: ['余额支付（可用 ¥' + util.fmtMoney(balance) + '）', '微信支付（演示）'],
          success: async (r) => {
            const method = r.tapIndex === 0 ? 'balance' : 'wxpay';
            if (method === 'balance' && balance < o.payAmount) {
              wx.showModal({
                title: '余额不足',
                content: '还差 ¥' + util.fmtMoney(o.payAmount - balance) + '，是否去充值？',
                confirmText: '去充值',
                success: (m) => { if (m.confirm) wx.navigateTo({ url: '/pages/wallet/wallet?recharge=1' }); resolve(); },
                fail: resolve
              });
              return;
            }
            try {
              await api.post('/api/orders/' + o.id + '/pay', { method }, { loading: '支付中' });
              wx.showToast({ title: '支付成功', icon: 'success' });
              this.fetch();
            } catch (e) {
              // 服务端判定「已付过」不是错误，刷新即可
              if (String(e && e.message || '').indexOf('已经付过款') > -1) this.fetch();
            } finally { resolve(); }
          },
          fail: () => resolve()
        });
      });
    } finally { unlock(); }
  },

  cancel(o) {
    wx.showModal({
      title: '取消订单', content: '确定要取消这笔订单吗？', confirmText: '确定取消',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await api.post('/api/orders/' + o.id + '/cancel', {}, { loading: true });
          wx.showToast({ title: '订单已取消', icon: 'none' });
          this.fetch();
        } catch (e) { /* 已提示 */ }
      }
    });
  },

  ship(o) {
    wx.showModal({
      title: '确认交付', content: '确认已完成交付？确认后买家即可确认完成。',
      editable: true, placeholderText: '交付说明（选填，如：放在 3 栋快递柜）',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await api.post('/api/orders/' + o.id + '/ship', { note: r.content || '' }, { loading: true });
          wx.showToast({ title: '已交付', icon: 'none' });
          this.fetch();
        } catch (e) { /* 已提示 */ }
      }
    });
  },

  confirm(o) {
    wx.showModal({
      title: '确认完成', content: '确认已收到物品？确认后该记录标记为已完成。',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await api.post('/api/orders/' + o.id + '/confirm', {}, { loading: true });
          wx.showToast({ title: '已确认完成', icon: 'success' });
          this.fetch();
        } catch (e) { /* 已提示 */ }
      }
    });
  },

  refund(o) {
    wx.showModal({
      title: '申请退款', editable: true, placeholderText: '请填写退款原因',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await api.post('/api/orders/' + o.id + '/refund', { reason: r.content || '买家申请退款' }, { loading: true });
          wx.showToast({ title: '已提交退款申请', icon: 'none' });
          this.fetch();
        } catch (e) { /* 已提示 */ }
      }
    });
  },

  decide(o, approve) {
    wx.showModal({
      title: approve ? '同意退款' : '拒绝退款',
      content: approve ? '同意后将把货款退还给买家。' : '拒绝后记录将回到「待交付」状态。',
      editable: !approve, placeholderText: '拒绝理由（选填）',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await api.post('/api/orders/' + o.id + '/refund/decide', { approve, note: r.content || '' }, { loading: true });
          wx.showToast({ title: approve ? '已同意退款' : '已拒绝退款', icon: 'none' });
          this.fetch();
        } catch (e) { /* 已提示 */ }
      }
    });
  },

  /**
   * 提醒发货 / 催买家付款：进会话并自动替用户发一条消息。
   * 之前只跳会话、什么都不发，用户还得自己再打一遍字。
   */
  remind(o) {
    const isBuyer = (o && o.isBuyer !== undefined) ? !!o.isBuyer : this.data.role === 'buyer';
    let text;
    if (isBuyer) text = '你好，我这边已经付款了（订单 ' + (o.orderNo || o.id) + '），麻烦尽快交付，谢谢～';
    else if (o.status === 'shipped') text = '你好，宝贝已经交付了（订单 ' + (o.orderNo || o.id) + '），麻烦确认完成，谢谢～';
    else text = '你好，订单 ' + (o.orderNo || o.id) + ' 还在等待确认，方便的时候确认一下，谢谢～';
    app.openChat({ peerId: peerIdOf(o, this.data.role), text });
  },

  /** 头像图片加载失败 → 退回字标（不留下破图） */
  onAvatarErr(e) {
    const idx = e.currentTarget.dataset.idx;
    const key = 'list[' + idx + '].counterpart.avatar';
    this.setData({ [key]: '' });
  },

  /** 空态按钮：回首页逛 */
  goExplore() { wx.switchTab({ url: '/pages/index/index' }); }
});
