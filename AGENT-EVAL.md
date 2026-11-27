# AI 客服 Agent 实测记录

> 本文件由 `tools/test-agent-batch.js` 自动生成，可复现。

| 项 | 值 |
|---|---|
| 测试时间 | 2026-11-27 21:03 |
| 模型 | glm-4-flash |
| 用例 | 25 条 × 1 次 = 25 次 |
| Agent 生效比例 | 96% |
| **工具命中率** | **100%**（17/17） |
| 不该调工具时未调 | 100%（8/8） |
| 参数报错率 | 0%（0/17 次调用） |
| 耗时 | 平均 4010ms / P50 3735ms / P90 6182ms / 最慢 15446ms |

## 逐条结果

| # | 问题 | 期望工具 | 实际调用 | 通道 | 耗时 | 结果 |
|---|---|---|---|---|---|---|
| 1 | 我的订单到哪了 | get_my_orders | get_my_orders | agent | 2344ms | ✓ |
| 2 | 我买的东西现在什么状态 | get_my_orders | get_my_orders | agent | 2599ms | ✓ |
| 3 | 有人拍我的东西吗 | get_my_orders | get_my_orders | agent | 2703ms | ✓ |
| 4 | 我有几笔订单 | get_my_orders | get_my_orders | agent | 2718ms | ✓ |
| 5 | 我待交付的订单有哪些 | get_my_orders | get_my_orders | agent | 4493ms | ✓ |
| 6 | 我卖出去的东西对方确认了吗 | get_my_orders | get_my_orders | agent | 2462ms | ✓ |
| 7 | 我待确认的订单还需要做什么 | get_my_orders | get_my_orders | agent | 1923ms | ✓ |
| 8 | 帮我看下我卖的耳机那笔单 | get_my_orders | get_my_orders | agent | 3870ms | ✓ |
| 9 | 商品 1 还在卖吗 | get_listing_detail | get_listing_detail | agent | 3735ms | ✓ |
| 10 | 第 3 号商品多少钱 | get_listing_detail | get_listing_detail | agent | 1884ms | ✓ |
| 11 | 编号 45 的东西是什么 | get_listing_detail | get_listing_detail | agent | 3907ms | ✓ |
| 12 | 帮我找自行车 | search_listings | search_listings | agent | 3672ms | ✓ |
| 13 | 有没有 200 以内的耳机 | search_listings | search_listings | agent | 5137ms | ✓ |
| 14 | 谁在卖考研资料 | search_listings | search_listings | agent | 3930ms | ✓ |
| 15 | 平台现在有多少东西在卖 | get_platform_stats | get_platform_stats | agent | 5342ms | ✓ |
| 16 | 哪个分区商品最多 | get_platform_stats | get_platform_stats | agent | 3973ms | ✓ |
| 17 | 平台有多少用户 | get_platform_stats | get_platform_stats | agent | 2417ms | ✓ |
| 18 | 怎么发布闲置 | （不调） | — | agent | 7018ms | ✓ |
| 19 | 怎么查看订单 | （不调） | — | agent | 3975ms | ✓ |
| 20 | 支付方式有哪些 | （不调） | — | agent | 1515ms | ✓ |
| 21 | 怎么拼单 | （不调） | — | agent | 6182ms | ✓ |
| 22 | 遇到骗子怎么办 | （不调） | — | fallback | 15446ms | ✓ |
| 23 | 你好 | （不调） | — | agent | 1529ms | ✓ |
| 24 | 你们平台是做什么的 | （不调） | — | agent | 2807ms | ✓ |
| 25 | 人工客服怎么联系 | （不调） | — | agent | 4668ms | ✓ |

## 复现方式

```
ZHIPU_KEY=<你的 key> node tools/test-agent-batch.js
```

key 从环境变量读取，不落盘、不进代码包。