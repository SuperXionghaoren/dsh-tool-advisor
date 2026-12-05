#!/usr/bin/env python3
"""零依赖 JS 语法体检：跳过注释/字符串/模板串/正则字面量后检查括号平衡与非法 TS 残留。
不是完整解析器；用于没有 node 的设备上兜底。"""
import re, sys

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
    for m in re.finditer(r'^\s*(?:export\s+)?(?:interface|type)\s+[A-Za-z]+\b[^=\n]*\{', body, re.M):
        raise SystemExit(f'{path}: TS interface/type残留: {m.group(0).strip()[:60]}')
    for m in re.finditer(r'function\s+[A-Za-z_]+\s*\([^)]*\)\s*:\s*[A-Za-z<\[\]| ]+\s*\{', body):
        raise SystemExit(f'{path}: 返回类型标注残留: {m.group(0)[:60]}')
    for m in re.finditer(r'\b(const|let)\s+[A-Za-z_]+\s*:\s*[A-Za-z]', body):
        raise SystemExit(f'{path}: 变量类型标注残留: {m.group(0)[:60]}')
    for m in re.finditer(r'\bas\s+(const|unknown|string|number|[A-Z][A-Za-z]*)\b', body):
        raise SystemExit(f'{path}: TS as 断言残留: {m.group(0)[:60]}')
    for m in re.finditer(r'\(\s*_?[A-Za-z]+\s*:\s*[A-Za-z]', body):
        raise SystemExit(f'{path}: 箭头参数类型标注残留: {m.group(0)[:60]}')
    print(path, 'OK')

for p in sys.argv[1:]: check(p)
