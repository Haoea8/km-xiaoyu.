const app = getApp();

Component({
  data: {
    selected: 0,
    unread: 0,
    /**
     * 是否被全屏弹窗「压住」（变暗 + 不可点），而不是隐藏。
     *
     * 为什么需要：app.json 里 tabBar.custom = true，自定义 tabBar 渲染在
     * 独立于页面的层，页面里 position:fixed 的遮罩 z-index 再高也压不到它
     * （实测：公告弹窗打开时底部 5 个 tab 依然清晰可点）。
     * 做法是在 tabBar 内部铺一层与页面遮罩同色的 .tb-veil：
     * 视觉上连成一片变暗，同时 catchtap / catchtouchmove 挡住所有操作。
     *
     * 由 app.setTabBarMasked() 统一改，页面不要自己 setData。
     */
    masked: false,
    /**
     * 注意：list 是「视觉顺序」，中间多了发布按钮（key=publish），
     * 所以它的下标和 app.json 里 tabBar.list 的下标并不一致。
     * 高亮一律按 key / pagePath 反查，页面不要传下标。
     */
    list: [
      { pagePath: '/pages/index/index', text: '首页', key: 'home' },
      { pagePath: '/pages/circle/circle', text: '圈子', key: 'circle' },
      { pagePath: '', text: '', key: 'publish' },
      { pagePath: '/pages/message/message', text: '消息', key: 'message' },
      { pagePath: '/pages/profile/profile', text: '我的', key: 'mine' }
    ]
  },

  lifetimes: {
    attached() {
      app.tabbar = this;
      // 此刻页面路由可能还没注册，syncSelected 内部会自行重试
      this.syncSelected();
      this.syncUnread();
      // 组件可能是切 tab 后才挂载的，要把「当前是否该压住」同步过来，
      // 否则弹窗打开期间新挂载的 tabBar 实例会带着 masked:false 冒出来
      this.setData({ masked: !!app.globalData.tabbarMasked });
    },
    detached() { if (app.tabbar === this) app.tabbar = null; }
  },

  pageLifetimes: {
    show() {
      this.syncSelected();
      // 每个 tab 页面各有一个 tabBar 组件实例，而 app.setBadge() 只会更新
      // 「最近 attached 的那个」。若不在这里重新同步，未读数清零后
      // 别的实例仍会挂着旧红点（例如登出后消息 tab 还显示红点）。
      this.syncUnread();
      // 同理：切页回来要把遮罩状态纠正过来
      if (!!app.globalData.tabbarMasked !== this.data.masked) {
        this.setData({ masked: !!app.globalData.tabbarMasked });
      }
    }
  },

  methods: {
    /** 从全局状态同步未读数（切页时调用，保证不会残留旧红点） */
    syncUnread() {
      // 用 totalUnread()：角标汇总「私信 + 互动消息」两类未读，
      // 直接读 globalData.unread 会漏掉互动那部分。
      const n = typeof app.totalUnread === 'function'
        ? app.totalUnread()
        : (app.globalData.unread || 0);
      if (n !== this.data.unread) this.setData({ unread: n });
    },

    /** 供 app.setBadge() 调用，语义更明确 */
    setUnread(n) {
      const v = Number(n) || 0;
      if (v !== this.data.unread) this.setData({ unread: v });
    },
    /** 页面 onShow 时主动调用，最可靠：按 key 定位高亮 */
    setActive(key) {
      const idx = this.data.list.findIndex((it) => it.key === key);
      if (idx > -1 && idx !== this.data.selected) {
        this.setData({ selected: idx });
      }
    },

    /**
     * 压罩上的点击/滑动一律吞掉。
     * tabBar 在独立渲染层，弹窗开着时用户仍能点到这里 ——
     * 这个空 handler 只用来让 catchtap / catchtouchmove 有绑定对象。
     */
    onVeilTap() {},

    /**
     * 兜底：按当前页面路由反查高亮。
     * 组件生命周期里 getCurrentPages() 可能为空或 route 尚未就绪，
     * 因此失败时做一次短延迟重试，避免高亮停留在初始值。
     */
    syncSelected(retried) {
      const pages = getCurrentPages();
      const cur = pages.length ? pages[pages.length - 1] : null;
      const route = cur && cur.route ? '/' + cur.route : '';

      if (route) {
        const idx = this.data.list.findIndex((it) => it.pagePath === route);
        if (idx > -1) {
          if (idx !== this.data.selected) this.setData({ selected: idx });
          return;
        }
      }

      if (!retried) {
        setTimeout(() => this.syncSelected(true), 80);
      }
    },

    onTap(e) {
      const { index, item } = e.currentTarget.dataset;
      if (item.key === 'publish') {
        if (!app.guard()) return;
        wx.navigateTo({ url: '/pages/publish/publish' });
        return;
      }

      const target = Number(index);
      const current = this.data.selected;

      // 点的是当前页：无需切换
      if (target === current) return;

      // 先本地点亮（setData 会同步改 this.data.selected，
      // 所以上面必须先用 current 判断完，否则这里会把判断结果改掉）
      this.setActive(item.key);

      wx.switchTab({
        url: item.pagePath,
        fail: () => this.syncSelected(true)
      });
    }
  }
});
