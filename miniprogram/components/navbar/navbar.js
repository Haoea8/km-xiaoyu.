Component({
  options: { multipleSlots: true, addGlobalClass: true },
  properties: {
    title: { type: String, value: '' },
    /** 是否显示返回键 */
    back: { type: Boolean, value: true },
    /** 透明底色（首页用） */
    transparent: { type: Boolean, value: false },
    /** 白色文字（深色背景上） */
    light: { type: Boolean, value: false },
    /** 底部是否需要 1px 分割线 */
    line: { type: Boolean, value: false }
  },
  data: {
    statusBarHeight: 20,
    navBarHeight: 64,
    /**
     * 右侧插槽距屏幕右边缘的距离（px）。
     *
     * ⚠️ 默认值 16 是「什么都不考虑」的写法，而微信**胶囊按钮**（···和◎）就钉在右上角，
     * 胶囊宽约 87px、距右约 7px —— 所以右边距 16rpx(≈8px) 的插槽内容
     * 会**正好被胶囊压住**：点不到、看着像被截断。发布页的「发布」、
     * 圈子页的「发帖」、资料页的「上传」等 9 个页面都是这个症状。
     *
     * 解法：从 app.globalData.navRightPad 读预计算好的值。
     *
     * ⚠️ 这里**不再自己调** getMenuButtonBoundingClientRect()。
     * 组件在每个页面都会挂载一次，调用一次就抛一次错 ——
     * 开发者工具 3.8.x 基础库有 global.windowMap is not iterable 的 bug，
     * 结果每进一个页面控制台就多一条红。改由 app.js 在 onLaunch 里算一次。
     */
    rightPad: 96
  },
  lifetimes: {
    attached() {
      const app = getApp();
      const g = (app && app.globalData) || {};
      // 兜底：onLaunch 若还没跑完（极早期挂载），这里给的也是安全默认值
      this.setData({
        statusBarHeight: g.statusBarHeight || 20,
        navBarHeight: g.navBarHeight || 64,
        rightPad: g.navRightPad || 96
      });
    }
  },
  methods: {
    /**
     * 返回。
     *
     * 三个坑一起治（真机复现过"点返回退不出去"）：
     *
     * ① 栈深 > 1 时不能只调 navigateBack —— 若这一页是 redirectTo 顶替上来的，
     *    它的上一页可能已经被销毁，navigateBack 会静默失败，页面纹丝不动。
     *    这里改成"失败就兜底回首页"，保证任何情况下都有去处。
     *
     * ② 栈深 = 1 时（扫码/分享卡片直接进来）直接 switchTab 回首页。
     *    但如果当前页本身就是 tabBar 页，switchTab 到自己会失败 —— 需要判断。
     *
     * ③ 连点会排队触发两次后退，退过头的现象是"点一下退两层"。
     *    加 300ms 节流。
     */
    onBack() {
      if (this._backing) return;
      this._backing = true;
      setTimeout(() => { this._backing = false; }, 300);

      const pages = getCurrentPages();
      const cur = pages[pages.length - 1] || {};
      const toHome = () => wx.switchTab({
        url: '/pages/index/index',
        fail: () => wx.reLaunch({ url: '/pages/index/index' })
      });

      if (pages.length > 1) {
        wx.navigateBack({
          delta: 1,
          // 上一页已销毁 / 栈状态异常时，navigateBack 不报错但也不动 —— 必须兜底
          fail: toHome
        });
        return;
      }

      // 栈里只有自己：tabBar 页不能 switchTab 到自己，直接 reLaunch 更稳
      const isTab = ['pages/index/index', 'pages/circle/circle',
                     'pages/message/message', 'pages/profile/profile']
        .indexOf(cur.route) >= 0;
      if (isTab) wx.switchTab({ url: '/pages/index/index', fail: toHome });
      else toHome();
    }
  }
});
