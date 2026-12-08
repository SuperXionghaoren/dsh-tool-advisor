#!/usr/bin/env python3
"""零依赖 JS 语法体检：跳过注释/字符串/模板串/正则字面量后检查括号平衡与非法 TS 残留。
不是完整解析器；用于没有 node 的设备上兜底。"""
import re, sys, json

def check(path):
    src = open(path, encoding='utf-8').read()
    n = len(src); i = 0; line = 1
    stack = []; pairs = {')': '(', ']': '[', '}': '{'}
    last_sig = ''
    while i < n:
        c = src[i]
        if c == '\n': line += 1
        if src.startswith('//', i):
            j = src.find('\n', i); i = n if j < 0 else j; continue
        if src.startswith('/*', i):
            j = src.find('*/', i + 2)
            if j < 0: raise SystemExit(f'{path}:{line}: unterminated comment')
            line += src.count('\n', i, j); i = j + 2; continue
        if c in '\'"`':
            q = c; j = i + 1
            while j < n:
                if src[j] == '\\': j += 2; continue
                if src[j] == q: break
                if q != '`' and src[j] == '\n': raise SystemExit(f'{path}:{line}: unterminated string')
                j += 1
            if j >= n: raise SystemExit(f'{path}:{line}: unterminated string')
            i = j + 1; last_sig = 'x'; continue
        if c == '/' and last_sig in '(,=:[!&|?{};' and not src.startswith('/=', i):
            j = i + 1; in_class = False
            while j < n:
                ch = src[j]
                if ch == '\\': j += 2; continue
                if ch == '[': in_class = True
                elif ch == ']': in_class = False
                elif ch == '/' and not in_class: break
                elif ch == '\n': raise SystemExit(f'{path}:{line}: unterminated regex')
                j += 1
            if j >= n: raise SystemExit(f'{path}:{line}: unterminated regex')
            j += 1
            while j < n and src[j].isalpha(): j += 1
            i = j; last_sig = 'x'; continue
        if c in '([{': stack.append((c, line))
        elif c in ')]}':
            if not stack or stack[-1][0] != pairs[c]: raise SystemExit(f'{path}:{line}: mismatched {c}')
            stack.pop()
        if not c.isspace(): last_sig = c
        i += 1
    if stack: raise SystemExit(f'{path}: unclosed {stack[-1]}')
    body = re.sub(r'/\*.*?\*/|//[^\n]*', '', src, flags=re.S)
    # TS 残留检查要在剥离字符串/正则后的文本上做，避免 CSS 字符串（如 '(hover: hover)'）误报。
    body_nostr = re.sub(r"'(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\"|`(?:\\.|[^`\\])*`", "''", body)
    for m in re.finditer(r'^\s*(?:export\s+)?(?:interface|type)\s+[A-Za-z]+\b[^=\n]*\{', body_nostr, re.M):
        raise SystemExit(f'{path}: TS interface/type残留: {m.group(0).strip()[:60]}')
    for m in re.finditer(r'function\s+[A-Za-z_]+\s*\([^)]*\)\s*:\s*[A-Za-z<\[\]| ]+\s*\{', body_nostr):
        raise SystemExit(f'{path}: 返回类型标注残留: {m.group(0)[:60]}')
    for m in re.finditer(r'\b(const|let)\s+[A-Za-z_]+\s*:\s*[A-Za-z]', body_nostr):
        raise SystemExit(f'{path}: 变量类型标注残留: {m.group(0)[:60]}')
    for m in re.finditer(r'\bas\s+(const|unknown|string|number|[A-Z][A-Za-z]*)\b', body_nostr):
        raise SystemExit(f'{path}: TS as 断言残留: {m.group(0)[:60]}')
    for m in re.finditer(r'\(\s*_?[A-Za-z]+\s*:\s*[A-Za-z]', body_nostr):
        raise SystemExit(f'{path}: 箭头参数类型标注残留: {m.group(0)[:60]}')
    # import 的具名导出必须真的在目标包的导出表里（core 包在 cores/*/node_modules/@deepseek-ai 下）。
    # 遇到 `export * from './x.js'` 递归合并被重导出文件的导出名，而不是放弃检查。
    import glob, os
    core = glob.glob('/data/storage/el2/base/haps/entry/files/dsh/cores/*/node_modules/@deepseek-ai')
    if core:
        base = core[-1]
        def exports_of(pkgdir, entry, seen):
            path = os.path.join(pkgdir, entry)
            if path in seen: return set()
            seen.add(path)
            try: src = open(path, encoding='utf-8').read()
            except Exception: return set()
            names = set()
            for e in re.finditer(r'export\s*\{([^}]+)\}', src):
                for n in e.group(1).split(','):
                    n = n.strip().split(' as ')[-1].strip()
                    if n: names.add(n)
            for e in re.finditer(r'export\s+(?:async\s+)?(?:function|class|const|let)\s+([A-Za-z_$][\w$]*)', src):
                names.add(e.group(1))
            for e in re.finditer(r"export\s*\*\s*from\s*'([^']+)'", src):
                sub = e.group(1)
                if sub.startswith('.'):
                    sub_entry = os.path.normpath(os.path.join(os.path.dirname(entry), sub))
                    names |= exports_of(pkgdir, sub_entry, seen)
            return names
        for m in re.finditer(r"import\s*\{([^}]+)\}\s*from\s*'(@deepseek-ai/[^'/]+)(?:/([^']+))?'", body):
            names = [n.strip() for n in m.group(1).split(',') if n.strip()]
            pkg, sub = m.group(2), m.group(3)
            # base 已经是 node_modules/@deepseek-ai，只取包名最后一段，避免拼出 @deepseek-ai/@deepseek-ai/…
            pkgdir = os.path.join(base, pkg.split('/', 1)[1])
            pkgjson = os.path.join(pkgdir, 'package.json')
            if not os.path.exists(pkgjson):
                raise SystemExit(f'{path}: 找不到包 {pkg} 的 package.json（{pkgjson}）')
            try: exp = json.load(open(pkgjson))['exports']
            except Exception as e:
                raise SystemExit(f'{path}: 读 {pkg} 的 exports 失败: {e}')
            target = exp.get('./' + sub if sub else '.', exp.get('.'))
            entry = target.get('default') if isinstance(target, dict) else target
            if not entry: continue
            exported = exports_of(pkgdir, entry, set())
            for n in names:
                if n not in exported:
                    raise SystemExit(f'{path}: {pkg} 未导出 `{n}`（已导出: {sorted(exported)[:12]}…）')
    print(path, 'OK')

for p in sys.argv[1:]: check(p)
