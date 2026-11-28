Component({
  options: { addGlobalClass: true },
  properties: {
    /** 空状态主文案 */
    text: { type: String, value: '这里空空如也' },
    /** 副文案 */
    tip: { type: String, value: '' },
    /**
     * 副文案的旧名字。
     * 全项目 13 处调用写的是 sub="..."，而组件原来只认 tip，
     * 导致副文案一直不显示。保留这个别名，两侧都不用改。
     */
    sub: { type: String, value: '' },
    /** 图标名：box | chat | order | search | net | star（对应 /static/empty/<icon>.png） */
    icon: { type: String, value: 'box' },
    /** 直接指定图标图片地址，优先级高于 icon */
    src: { type: String, value: '' },
    /** 操作按钮文案（可选，不传就不显示按钮） */
    action: { type: String, value: '' },
    /** 局部区块用：白卡内嵌、图标在左文案在右 */
    compact: { type: Boolean, value: false }
  },
  methods: {
    /** 点按钮只抛事件，跳哪由页面决定（组件不硬编码路由） */
    onAction() { this.triggerEvent('action'); }
  }
});
