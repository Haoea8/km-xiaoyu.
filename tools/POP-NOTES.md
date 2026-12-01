# 回弹实现记录（B 方案）

## 一、写法：pop1 / pop2 交替

`app.wxss`：

```css
@keyframes iconPop1{ 0%{transform:scale(1)} 35%{transform:scale(.72)} 62%{transform:scale(1.28)} 100%{transform:scale(1)} }
@keyframes iconPop2{ /* 与 iconPop1 完全一致 */ }
.pop1{ animation: iconPop1 0.26s cubic-bezier(0.3,1.4,0.5,1); }
.pop2{ animation: iconPop2 0.26s cubic-bezier(0.3,1.4,0.5,1); }
```

各页 data 存三态字符串 `''` / `'pop1'` / `'pop2'`：

```js
bump(key) {
  this.setData({ [key]: this.data[key] === 'pop1' ? 'pop2' : 'pop1' });
}
```

wxml 直接绑 `class="xxx {{popFav}}"`（值本身就是类名）。

## 二、为什么不用「先 setData(false) → 16ms → true」

**先更正一个我之前的错误结论。** 我一开始说"两次 setData 会被渲染层合并成一次，
类名等于没变，所以动画不重播"。用 Chrome 实测（`tools/pop-test.html`，读
`getComputedStyle().animationName`）结果：

```
A 旧写法 remove → 16ms → add：
   1st  final=iconPop1
   2nd  afterRemove=none  final=iconPop1      ← 真的变回 iconPop1 了
   3rd  afterRemove=none  final=iconPop1
B 新写法 pop1/pop2 交替：
   1:iconPop1   2:iconPop2   3:iconPop1
```

所以旧写法在浏览器里是**能重播**的，我说"被合并"是错的。

改动它的真实理由是**时序依赖**：它赌"16ms 足够跨过一次渲染"。小程序 setData 要走
JS → 渲染层 的桥，设备慢 / 页面重 / 工具卡的时候 16ms 未必够，中间那帧可能不存在，
表现成"有时候弹有时候不弹"。pop1/pop2 只 setData 一次，animation-name 变了必然重播，
不依赖任何时序，`setTimeout` 全删。

## 三、你没在开发者工具里看到回弹的真正原因：幅度太小

本项目的图标只有 26~34rpx（13~17px）：

| 位置 | rpx | px | 旧幅度直径变化 | 新幅度 |
|---|---|---|---|---|
| 校园墙列表 `wf-ico-img` | 26 | 13 | 5.2 px | 7.3 px |
| 校园墙详情 `wa-ico-img` | 28 | 14 | 5.6 px | 7.8 px |
| 帖子卡 `pc-ico-img` / 资料 `fl-ico-img` | 32 | 16 | 6.4 px | 9.0 px |
| 商品详情 `d-f-ico-img` / 帖子详情 `pa-ico-img` | 34 | 17 | 6.8 px | 9.5 px |

直径变化 = 边长 × (最大缩放 − 最小缩放)。旧幅度 0.78→1.18 只有 5~7px，摊在约 180ms 里，
每秒才变三十几像素 —— 眼睛抓不到。改成 0.72→1.28 后提到 7~9.5px，才看得出来。

对比页：`tools/pop-verify.html`（四档真实尺寸，上下两排可点重播）。

## 四、接入位置（9 处）

| 文件 | 字段 | 触发 |
|---|---|---|
| pages/detail/detail | popFav / popWant / popReport | onFav / onWant / onReport |
| pages/post-detail/post-detail | popLike / popFav | onLike / onFav |
| components/post-card/post-card | popLike | onLike（组件内自播，再透传事件） |
| pages/wall/wall | popId + popCls | onLike（列表多条，按 id 只弹被点的那颗） |
| pages/wall-detail/wall-detail | popLike | onLike |
| pages/resource-detail/resource-detail | popLike | onLike |

列表类（wall）不能用单一布尔开关，否则点赞会让整页所有心一起弹，所以存 `popId` + `popCls`。

## 五、举报的特殊处理

`popReport` 只回弹，**绝不改颜色、不换字符**。
用户明确要求：「你这个举报点了变成这样啊，到时候改的时候不要给我搞成这样」。
真实代码 `.d-f-warn::after{content:'!';color:#FFB300;}` 本就无状态，是早期预览页写错了。

## 六、验证方式与局限

- 已做：`node --check` 全部 JS、wxss 花括号/注释闭合、wxml 绑定字段与 js data 逐条比对（10 项全 OK）、
  动画重播行为在 Chrome 实测。
- **未做**：微信开发者工具 / 真机实测。所有结论基于静态校验 + 浏览器等价实验。
