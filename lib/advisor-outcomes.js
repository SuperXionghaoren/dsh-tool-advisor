/**
 * 结局判定器，1:1 移植自 MiniMax Code（MIT）：
 *   · isExplicitInputTooLargeError / isFinalContextOverflow
 *       — packages/local-runtime-v2/src/application/agent/goal-evaluator-verifier.ts
 *   · isLLMContextOverflowMessage — packages/shared/src/llm-error-classifier.ts
 *   · parseContentReviewError — packages/agent-core/src/pi-turn-runner/content-review.ts
 *     （MiniMax 网关 `content_error`；DSH 的 pi-ai anthropic provider 把 SSE error 帧原样放进 errorMessage，
 *       所以同一套解析可直接复用。）
 */

const TOO_LARGE_RE = /context window|context length|input too large|request too large|prompt is too long/iu;

/** 抛出的 provider 错误或错误文本说输入超出模型。 */
export function isExplicitInputTooLargeError(error) {
  if (typeof error === 'string') return TOO_LARGE_RE.test(error);
  if (!error || typeof error !== 'object') return false;
  const code = Reflect.get(error, 'code');
  if (typeof code === 'string' && /(?:context|input|request).*(?:large|length|window)/iu.test(code)) {
    return true;
  }
  const message = error instanceof Error ? error.message : '';
  return TOO_LARGE_RE.test(message);
}

/**
 * 各家 provider「prompt 超过上下文窗口」的措辞。只保留无歧义的形态；
 * 裸 provider code（MiniMax 2013、Zhipu 1261/1210）是泛化的 invalid-params 码，不单独采信。
 */
const LLM_CONTEXT_OVERFLOW_MESSAGE_RES = [
  /\bprompt is too long\b|\bexceeds? (?:the )?context limit\b/i,
  /\bcontext window exceeds limit\b/i,
  /\bexceeds the context window\b|\binput tokens exceed the configured limit\b/i,
  /\bmaximum context length\b|\bmodel'?s maximum context limit\b/i,
  /\binput is too long for requested model\b|\bprompt tokens \(\d+\) exceed model maximum\b/i,
  /\bcontext[_ ]length[_ ]exceeded\b|\bmodel_context_window_exceeded\b/i,
  /\bexceeds the maximum number of tokens allowed\b|\binput token count is \d+ but model only supports up to\b/i,
  /\bexceeded model token limit\b|\bsupports only \d+k context\b|\bmodel max length exceeded\b/i,
  /\bprompt exceeds max(?:imum)? length\b|prompt\s*超长|\btokens in request more than max tokens allowed\b/i,
  /\brange of input length should be\b|\btotal message token length exceeds? model limit\b/i,
  /\bis longer than the model'?s context length\b|\bexceeds the available context size\b/i,
];

export function isLLMContextOverflowMessage(message) {
  return typeof message === 'string' && LLM_CONTEXT_OVERFLOW_MESSAGE_RES.some((p) => p.test(message));
}

/**
 * 终态响应表示请求超出模型上下文窗口。
 * 先读共享的 provider 措辞（主 Turn 的恢复也这么做）：pi-ai 自带的模式会漏掉若干家（如 Zhipu `Prompt exceeds max length`）。
 * @param {{ stopReason?: string, errorMessage?: string, usage?: { input?: number, output?: number, cacheRead?: number } }} final
 * @param {number} contextWindow
 */
export function isFinalContextOverflow(final, contextWindow) {
  if (final.stopReason === 'error' && isLLMContextOverflowMessage(final.errorMessage)) return true;
  const usage = Reflect.get(final, 'usage');
  if (usage && typeof usage === 'object') {
    // pi-ai isContextOverflow 的 usage 分支：静默溢出（z.ai 风格）与 length 截断（MiMo 风格）。
    const inputTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0);
    if (contextWindow && final.stopReason === 'stop' && inputTokens > contextWindow) return true;
    if (contextWindow && final.stopReason === 'length' && (usage.output ?? 0) === 0 && inputTokens >= contextWindow * 0.99) {
      return true;
    }
    if (final.stopReason === 'error' && isExplicitInputTooLargeError(final.errorMessage)) return true;
    return false;
  }
  return final.stopReason === 'error' && isExplicitInputTooLargeError(final.errorMessage);
}

// ── 网关内容审核（content_error）────────────────────────────────────────────────────

/** 从网关 content_error 解析出的结构化信息。 */
export function parseContentReviewError(source) {
  if (typeof source === 'string') return parseText(source);
  if (source === null || typeof source !== 'object') return undefined;
  const record = source;
  return (
    fromBody(Reflect.get(record, 'error')) ??
    fromBody(record) ??
    (typeof record.message === 'string' ? parseText(record.message) : undefined) ??
    (typeof record.errorMessage === 'string' ? parseText(record.errorMessage) : undefined)
  );
}

function parseText(text) {
  if (!text.includes('content_error')) return undefined;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    return fromBody(JSON.parse(text.slice(start, end + 1)));
  } catch {
    return undefined;
  }
}

function fromBody(value) {
  if (!isRecord(value)) return undefined;
  const inner =
    value.type === 'content_error'
      ? value
      : isRecord(value.error) && value.error.type === 'content_error'
        ? value.error
        : undefined;
  if (!inner) return undefined;
  const message = readText(inner.message);
  const code = readInteger(inner.code);
  const action = readInteger(inner.action);
  const guidePrompt = readText(inner.guide_prompt);
  const suggestion = readText(inner.suggestion);
  const requestId = readText(inner.request_id);
  return {
    ...(message === undefined ? {} : { message }),
    ...(code === undefined ? {} : { code }),
    ...(action === undefined ? {} : { action }),
    ...(guidePrompt === undefined ? {} : { guidePrompt }),
    ...(suggestion === undefined ? {} : { suggestion }),
    ...(requestId === undefined ? {} : { requestId }),
  };
}

function readInteger(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? value : undefined;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return undefined;
}

function readText(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isRecord(value) {
  return value !== null && typeof value === 'object';
}
