#!/usr/bin/env python3
"""advisor-outcomes.js 的同构复刻 + MiniMax 测试向量交叉验证。"""
import re, json

TOO_LARGE = re.compile(r'context window|context length|input too large|request too large|prompt is too long', re.I)
def is_explicit_input_too_large(error):
    if isinstance(error, str): return bool(TOO_LARGE.search(error))
    if not error or not isinstance(error, dict): return False
    code = error.get('code')
    if isinstance(code, str) and re.search(r'(?:context|input|request).*(?:large|length|window)', code, re.I): return True
    msg = error.get('message', '') if isinstance(error.get('message'), str) else ''
    return bool(TOO_LARGE.search(msg))

RES = [re.compile(p, re.I) for p in [
    r"\bprompt is too long\b|\bexceeds? (?:the )?context limit\b",
    r"\bcontext window exceeds limit\b",
    r"\bexceeds the context window\b|\binput tokens exceed the configured limit\b",
    r"\bmaximum context length\b|\bmodel'?s maximum context limit\b",
    r"\binput is too long for requested model\b|\bprompt tokens \(\d+\) exceed model maximum\b",
    r"\bcontext[_ ]length[_ ]exceeded\b|\bmodel_context_window_exceeded\b",
    r"\bexceeds the maximum number of tokens allowed\b|\binput token count is \d+ but model only supports up to\b",
    r"\bexceeded model token limit\b|\bsupports only \d+k context\b|\bmodel max length exceeded\b",
    r"\bprompt exceeds max(?:imum)? length\b|prompt\s*超长|\btokens in request more than max tokens allowed\b",
    r"\brange of input length should be\b|\btotal message token length exceeds? model limit\b",
    r"\bis longer than the model'?s context length\b|\bexceeds the available context size\b",
]]
def is_ctx_overflow_msg(m): return isinstance(m, str) and any(p.search(m) for p in RES)

def is_final_context_overflow(final, w):
    if final.get('stopReason') == 'error' and is_ctx_overflow_msg(final.get('errorMessage')): return True
    usage = final.get('usage')
    if usage is not None:
        inp = (usage.get('input') or 0) + (usage.get('cacheRead') or 0)
        if w and final.get('stopReason') == 'stop' and inp > w: return True
        if w and final.get('stopReason') == 'length' and (usage.get('output') or 0) == 0 and inp >= w * 0.99: return True
        if final.get('stopReason') == 'error' and is_explicit_input_too_large(final.get('errorMessage')): return True
        return False
    return final.get('stopReason') == 'error' and is_explicit_input_too_large(final.get('errorMessage'))

def read_int(v):
    if isinstance(v, int): return v
    if isinstance(v, str) and v.isdigit(): return int(v)
    return None
def read_text(v): return v if isinstance(v, str) and v else None
def from_body(v):
    if not isinstance(v, dict): return None
    inner = v if v.get('type') == 'content_error' else (v.get('error') if isinstance(v.get('error'), dict) and v['error'].get('type') == 'content_error' else None)
    if not inner: return None
    out = {}
    for k, f in [('message', read_text), ('code', read_int), ('action', read_int), ('guide_prompt', read_text), ('suggestion', read_text), ('request_id', read_text)]:
        val = f(inner.get(k))
        if val is not None: out[{'guide_prompt': 'guidePrompt', 'request_id': 'requestId'}.get(k, k)] = val
    return out
def parse_text(t):
    if 'content_error' not in t: return None
    s = t.find('{'); e = t.rfind('}')
    if s < 0 or e <= s: return None
    try: return from_body(json.loads(t[s:e+1]))
    except Exception: return None
def parse_content_review(source):
    if isinstance(source, str): return parse_text(source)
    if source is None or not isinstance(source, dict): return None
    return (from_body(source.get('error')) or from_body(source)
            or (parse_text(source['message']) if isinstance(source.get('message'), str) else None)
            or (parse_text(source['errorMessage']) if isinstance(source.get('errorMessage'), str) else None))

# ── MiniMax 测试向量 ────────────────────────────────────────────────────────────────
# advisor-tool.test.ts: Messages API / Zhipu 两种措辞都判溢出
for m in ['prompt is too long: 230000 tokens > 200000 maximum', 'Prompt exceeds max length',
          "invalid params, context window exceeds limit (2013)", "This model's maximum context length is 128000 tokens"]:
    assert is_ctx_overflow_msg(m), m
assert not is_ctx_overflow_msg('invalid params (2013)')  # 裸码不采信
assert is_final_context_overflow({'stopReason': 'error', 'errorMessage': 'prompt is too long: 5 tokens > 4 maximum'}, 100)
assert is_final_context_overflow({'stopReason': 'stop', 'usage': {'input': 150, 'cacheRead': 0}}, 100)       # z.ai 静默溢出
assert is_final_context_overflow({'stopReason': 'length', 'usage': {'input': 100, 'cacheRead': 0, 'output': 0}}, 100)  # MiMo 截断
assert not is_final_context_overflow({'stopReason': 'stop', 'usage': {'input': 50, 'cacheRead': 0}}, 100)
assert is_explicit_input_too_large({'code': 'CONTEXT_WINDOW_EXCEEDED'})
assert is_explicit_input_too_large('input too large')
assert not is_explicit_input_too_large({'code': 'RATE_LIMIT'})
print('overflow classifiers OK')

# content-review: 网关 SSE 帧、对象体、400 文本、非审核错误
body = json.dumps({'type': 'error', 'error': {'type': 'content_error', 'message': 'content unavailable', 'code': 50201, 'action': 4, 'guide_prompt': 'GATEWAY-GUIDE', 'request_id': 'req-advisor'}})
p = parse_content_review(body)
assert p == {'message': 'content unavailable', 'code': 50201, 'action': 4, 'guidePrompt': 'GATEWAY-GUIDE', 'requestId': 'req-advisor'}, p
assert parse_content_review({'error': {'type': 'content_error', 'message': 'x'}}) == {'message': 'x'}
# advisor-tool.test.ts: 顾问请求不带重发，网关打回一次就结束
assert parse_content_review('400 invalid_request_error: messages.0: unsupported field\nrequest id abc') is None
assert parse_content_review(None) is None
assert parse_content_review({'errorMessage': body}) is not None  # pi-ai 透传到 errorMessage
print('content_error parser OK')
