# -*- coding: utf-8 -*-
"""扫描所有 wxss，找出「看起来是按钮」的规则及其 height，按 84/88/其他 分组。"""
import os, re, collections

ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'miniprogram')
BTN_HINT = re.compile(r'btn|button|act-|f-main|f-ghost|f-chat|f-buy|f-mine|f-submit|'
                      r'f-cancel|submit|cancel|login|guest|wx-|le-btn|foot|more-|step-|'
                      r'chip|tab|sw-|oper|action', re.I)

rows = []
for dp, _, fns in os.walk(ROOT):
    for fn in fns:
        if not fn.endswith('.wxss'):
            continue
        p = os.path.join(dp, fn)
        rel = os.path.relpath(p, ROOT).replace('\\', '/')
        src = open(p, encoding='utf-8').read()
        # 去掉注释
        src = re.sub(r'/\*.*?\*/', '', src, flags=re.S)
        # 逐条规则
        for m in re.finditer(r'([^{}]+)\{([^{}]*)\}', src):
            sels = m.group(1).strip()
            body = m.group(2)
            if not BTN_HINT.search(sels):
                continue
            hm = re.search(r'(?<!min-)(?<!max-)\bheight\s*:\s*(\d+)rpx', body)
            if not hm:
                continue
            h = int(hm.group(1))
            if h < 56 or h > 100:
                continue
            # 排除头像类（宽高相等）
            wm = re.search(r'\bwidth\s*:\s*(\d+)rpx', body)
            if wm and int(wm.group(1)) == h:
                continue
            rows.append((h, rel, sels.replace('\n', ' ')[:90]))

g = collections.defaultdict(list)
for h, rel, sels in rows:
    g[h].append((rel, sels))

print('总命中 %d 条\n' % len(rows))
for h in sorted(g, reverse=True):
    print('=== %drpx  (%d 条)' % (h, len(g[h])))
    for rel, sels in sorted(g[h]):
        print('   %-46s %s' % (rel, sels))
    print()
