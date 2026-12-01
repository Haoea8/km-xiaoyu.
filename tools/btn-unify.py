# -*- coding: utf-8 -*-
"""
按钮高度统一：88rpx + min-height:44px 兜底
- 只改 height 数值，并追加 min-height: 44px（已存在则跳过）
- 不碰 padding / font-size / 颜色 / 圆角
- 每处改动都精确指定文件 + 选择器，不做通配替换
"""
import os, re, sys, json

ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'miniprogram')

# (相对路径, 选择器, 期望旧高度)
PLAN = [
    # ---- 全局基类 ----
    ('app.wxss', '.btn', 80),
    ('app.wxss', '.btn-lg', 92),
    # 详情页底栏（app.wxss 全局 footer-pad 同时抬一档）
    ('app.wxss', '.footer-pad', None),

    # ---- 详情页 ----
    ('pages/detail/detail.wxss', '.d-f-chat', 84),
    ('pages/detail/detail.wxss', '.d-f-buy', 84),
    ('pages/detail/detail.wxss', '.d-f-mine', 84),

    # ---- 拼单详情 ----
    ('pages/group-detail/group-detail.wxss', '.f-copy', 84),
    ('pages/group-detail/group-detail.wxss', '.f-share', 84),
    ('pages/group-detail/group-detail.wxss', '.f-main', 84),
    ('pages/group-detail/group-detail.wxss', '.f-done', 84),
    ('pages/group-detail/group-detail.wxss', '.f-quit', 84),

    # ---- 订单确认 ----
    ('pages/order-confirm/order-confirm.wxss', '.btn-ghost', 84),
    ('pages/order-confirm/order-confirm.wxss', '.btn-main', 84),

    # ---- 资源详情 ----
    ('pages/resource-detail/resource-detail.wxss', '.f-btn', 84),
    ('pages/resource-detail/resource-detail.wxss', '.f-main', 84),

    # ---- 订单详情 ----
    ('pages/order-detail/order-detail.wxss', '.f-btn', 80),

    # ---- 用户页 / 首页 ----
    ('pages/user/user.wxss', '.act-btn', 84),
    ('pages/index/index.wxss', '.np-btn', 84),

    # ---- 登录类（96/92 偏胖，收到 88）----
    ('pages/login/login.wxss', '.wx-btn', 96),
    ('pages/profile/profile.wxss', '.login-btn', 92),
    ('pages/address/address.wxss', '.fab-text', 92),
    ('pages/address/address.wxss', '.sheet-submit', 92),
    ('pages/wall/wall.wxss', '.sheet-submit', 92),
    ('pages/wallet/wallet.wxss', '.sheet-submit', 92),

    # ---- 已是 88，只补 min-height 兜底 ----
    ('pages/post-create/post-create.wxss', '.btn-cancel', 88),
    ('pages/post-create/post-create.wxss', '.btn-submit', 88),
    ('pages/publish/publish.wxss', '.btn-cancel', 88),
    ('pages/publish/publish.wxss', '.btn-submit', 88),
    ('pages/resource-upload/resource-upload.wxss', '.btn-cancel', 88),
    ('pages/resource-upload/resource-upload.wxss', '.btn-submit', 88),
    ('pages/settings/settings.wxss', '.save-btn', 88),
    ('pages/interaction/interaction.wxss', '.guest-btn', 88),
    ('pages/message/message.wxss', '.guest-btn', 88),

    # ---- 小号但需要点击区兜底 ----
    ('pages/collection/collection.wxss', '.go-btn', 80),
    ('pages/post-detail/post-detail.wxss', '.le-btn', 78),
    ('components/empty/empty.wxss', '.empty-action', 76),
]

TARGET = '88rpx'
MINH = 'min-height: 44px;'

def find_rule(src, sel):
    """返回 [(start, end, body)] —— 定位选择器完全匹配的规则块。
    选择器文本 = 从上一个 '}' 或 ';' 之后到 '{' 之前，先剥掉注释，
    否则紧跟在注释块后面的规则会定位失败（app.wxss 的 .btn 就踩过这个坑）。"""
    out = []
    for m in re.finditer(r'\{([^{}]*)\}', src):
        brace = m.start()
        head_start = max(src.rfind('}', 0, brace), src.rfind(';', 0, brace)) + 1
        head = src[head_start:brace]
        head = re.sub(r'/\*.*?\*/', '', head, flags=re.S)
        parts = [s.strip() for s in head.split(',')]
        if sel in parts:
            out.append((head_start, m.end(), m.group(1)))
    return out

def patch_file(rel, sel, old_h):
    p = os.path.join(ROOT, rel)
    src = open(p, encoding='utf-8').read()
    hits = find_rule(src, sel)
    if not hits:
        return ('MISS', rel, sel, '规则未找到')
    if len(hits) > 1:
        return ('MULTI', rel, sel, '命中 %d 处，需人工确认' % len(hits))

    start, end, body = hits[0]
    changed = []

    if old_h is None:
        # footer-pad 特例：只抬高度（calc(...) 写法要整段替换）
        m = re.search(r'height\s*:\s*calc\(\s*(\d+)rpx[^)]*\)\s*;', body)
        if m:
            newbody = body.replace(m.group(0),
                                   'height: calc(160rpx + env(safe-area-inset-bottom));')
            changed.append('%srpx(calc) -> 160rpx(calc)' % m.group(1))
        else:
            m = re.search(r'height\s*:\s*(\d+)rpx\s*;', body)
            if not m:
                return ('SKIP', rel, sel, '无高度')
            newbody = body.replace(m.group(0), 'height: 160rpx;')
            changed.append('%srpx -> 160rpx' % m.group(1))
    else:
        m = re.search(r'(?<!min-)(?<!max-)\bheight\s*:\s*(\d+)rpx\s*;', body)
        if not m:
            return ('SKIP', rel, sel, '无 height: Nrpx;')
        cur = int(m.group(1))
        if cur != old_h:
            return ('DRIFT', rel, sel, '期望 %d 实际 %d' % (old_h, cur))
        newbody = body
        if cur != 88:
            newbody = newbody.replace(m.group(0), 'height: %s;' % TARGET)
            changed.append('%drpx -> %s' % (cur, TARGET))
        else:
            changed.append('保持 88rpx')

    # 追加 min-height 兜底（若尚未存在）
    if MINH not in newbody:
        newbody = newbody.rstrip()
        if not newbody.endswith(';'):
            newbody += ';'
        newbody += '\n  ' + MINH + '\n'
        changed.append('+min-height:44px')
    else:
        changed.append('已有 min-height')

    new_src = src[:start] + src[start:end].replace(body, newbody) + src[end:]
    if new_src != src:
        open(p, 'w', encoding='utf-8', newline='\n').write(new_src)
    return ('OK', rel, sel, ', '.join(changed))

res = []
for rel, sel, old in PLAN:
    res.append(patch_file(rel, sel, old))

ok = [r for r in res if r[0] == 'OK']
bad = [r for r in res if r[0] != 'OK']

for st, rel, sel, note in ok:
    print('OK   %-44s %-16s %s' % (rel, sel, note))
print()
for st, rel, sel, note in bad:
    print('%-5s %-44s %-16s %s' % (st, rel, sel, note))
print('\n成功 %d / %d' % (len(ok), len(res)))
