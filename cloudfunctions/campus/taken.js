'use strict';
/**
 * 「已被占用」的商品 —— 展示层的统一口径。
 *
 * ---------------------------------------------------------------------------
 * 为什么单独抽成模块
 * ---------------------------------------------------------------------------
 * 一件商品被别人下单后，`listing.status` 并不会立刻变成 sold（还是 'on'），
 * 真正表示占用的是**订单状态**。所以列表 / 推荐 / 比价样本都必须按订单判断
 * 「还能不能买」，而不是只看 status。
 *
 * 释放是自动的：取消订单、超时自动关闭（sweepStaleOrders）、退款成功
 * → 订单离开占用集合 → 商品重新出现在在售列表。
 * 这正是原有设计（见 route-trade 里 /api/orders 的注释：
 * 「取消订单/退款后自动释放，不需要额外维护」），所以这里不加任何写操作。
 *
 * ---------------------------------------------------------------------------
 * 为什么现在才有这个文件
 * ---------------------------------------------------------------------------
 * 原来只有推荐位（route-extend 的 recommendListings）做了这个过滤，
 * 列表和比价样本没有 —— 于是能在「全部好物」和「平台同类在售 2 件」里
 * 看到自己刚预约掉的商品（2026-12-01 反馈）。
 * 三处各写一遍，漏掉一处看不出来，收敛成一处才有意义。
 *
 * 豁免：拼团 / 服务是一件事多人参与，被人拍下不影响别人继续买。
 */

const db = require('./db');

/** 处于「占用中」的订单状态。canceled / refunded 不算 —— 商品回到在售。 */
const BLOCKING_STATUS = ['pending', 'paid', 'shipped', 'refunding', 'done'];

/** 拼团、服务类一件多人，不参与占用判断 */
function exemptListing(l) {
  return !!l && (l.tradeMode === 'group' || l.tradeMode === 'service');
}

/**
 * 把「占用中」的订单归进集合。
 *
 * 关键一处：**超时未付款的挂单视为已释放**。
 * `sweepStaleOrders` 只在订单入口（下单 / 支付 / 订单列表）触发，
 * 商品列表和比价不经过那里 —— 如果只认 status，一张 30 分钟前就该关闭的挂单
 * 会一直把商品从列表里藏起来，直到有人恰好打开订单页。
 * 这里按 expireAt 读时判断（不写库，落库仍交给 sweep），两边结果一致。
 */
function collect(orders, set) {
  const now = Date.now();
  for (const o of (orders || [])) {
    if (!o || BLOCKING_STATUS.indexOf(o.status) === -1) continue;
    if (o.status === 'pending' && o.expireAt && Number(o.expireAt) < now) continue;
    set.add(Number(o.listingId));
  }
}

/**
 * 读出当前被占用的商品 id 集合。
 *
 * 读库失败退回内存镜像；再失败就返回空集 ——
 * 宁可多显示一件，也不能因为读不到订单把整个列表清空。
 */
async function takenListingIds() {
  let orders = null;
  try {
    orders = await db.readAllFromDb('orders');
  } catch (e) { /* 读库失败退回内存 */ }
  if (!orders || !orders.length) {
    try { orders = db.find('orders', () => true); } catch (e) { orders = []; }
  }
  const set = new Set();
  collect(orders, set);
  return set;
}

/**
 * 同步版本：本地镜像（server/src）是单实例内存库，没有多实例缓存不一致的问题，
 * 直接 db.find 就够，不用 async —— 那边的路由处理函数不是 async，
 * 强行改成 async 会牵动一整条调用链。
 */
function takenListingIdsSync() {
  let orders = [];
  try { orders = db.find('orders', () => true); } catch (e) { orders = []; }
  const set = new Set();
  collect(orders, set);
  return set;
}

/** 这件商品还能不能被别人买 */
function isTaken(set, l) {
  if (!set || !set.size || !l || exemptListing(l)) return false;
  return set.has(Number(l.id));
}

module.exports = { takenListingIds, takenListingIdsSync, isTaken, BLOCKING_STATUS, exemptListing };
