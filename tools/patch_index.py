#!/usr/bin/env python3
"""给 lib/index.js 增加 advisor.mode（tool/proactive）+ reviewEverySteps + proactive 审阅引擎。"""
import sys

p = '/storage/Users/currentUser/Download/com.work.pc.doubao/dsh-tool-advisor/lib/index.js'
s = open(p, encoding='utf-8').read()

def rep(old, new, tag):
    global s
    assert old in s, 'anchor missing: ' + tag
    s = s.replace(old, new, 1)

# ── 1) Config schema
rep("""  systemPrompt: z.string().default(''),
});""",
"""  systemPrompt: z.string().default(''),
  mode: z.union(['tool', 'proactive']).default('tool'),
  reviewEverySteps: z.number().step(1).min(1).max(1000).default(10),
});""", 'schema')

# ── 2) resolveConfig
rep("""  return Object.freeze({
    enabled: config.enabled ?? true,
    ...(provider === '' ? {} : { provider, model }),
    ...(reasoningEffort === '' ? {} : { reasoningEffort }),
    timeoutMs: config.timeoutMs ?? ADVISOR_CALL_TIMEOUT_MS,
    ...(maxOutputTokens > 0 ? { maxOutputTokens } : {}),
    systemPrompt: config.systemPrompt ?? '',
  });""",
"""  const mode = config.mode === 'proactive' ? 'proactive' : 'tool';
  const reviewEverySteps = config.reviewEverySteps ?? 10;
  if (!Number.isSafeInteger(reviewEverySteps) || reviewEverySteps < 1 || reviewEverySteps > 1000) {
    throw new Error('tool-advisor: reviewEverySteps must be an integer in 1..1000');
  }
  return Object.freeze({
    enabled: config.enabled ?? true,
    ...(provider === '' ? {} : { provider, model }),
    ...(reasoningEffort === '' ? {} : { reasoningEffort }),
    timeoutMs: config.timeoutMs ?? ADVISOR_CALL_TIMEOUT_MS,
    ...(maxOutputTokens > 0 ? { maxOutputTokens } : {}),
    systemPrompt: config.systemPrompt ?? '',
    mode,
    reviewEverySteps,
  });""", 'resolveConfig')

# ── 3) loadAdvisorState 透传
rep("""      timeoutMs: defaults.timeoutMs,
      maxOutputTokens: typeof parsed.maxOutputTokens === 'number' ? parsed.maxOutputTokens : 0,
      systemPrompt: defaults.systemPrompt,
    });""",
"""      timeoutMs: defaults.timeoutMs,
      maxOutputTokens: typeof parsed.maxOutputTokens === 'number' ? parsed.maxOutputTokens : 0,
      systemPrompt: defaults.systemPrompt,
      mode: parsed.mode === 'proactive' ? 'proactive' : 'tool',
      reviewEverySteps: typeof parsed.reviewEverySteps === 'number'
        && Number.isSafeInteger(parsed.reviewEverySteps)
        && parsed.reviewEverySteps >= 1 && parsed.reviewEverySteps <= 1000
        ? parsed.reviewEverySteps : defaults.reviewEverySteps,
    });""", 'loadState')

# ── 4) saveAdvisorState
rep("""  writeFileSync(path, JSON.stringify({
    enabled: next.enabled,
    provider: next.provider ?? '',
    model: next.model ?? '',
    reasoningEffort: next.reasoningEffort ?? '',
    maxOutputTokens: next.maxOutputTokens ?? 0,
  }, null, 2) + '\\n', 'utf8');""",
"""  writeFileSync(path, JSON.stringify({
    enabled: next.enabled,
    provider: next.provider ?? '',
    model: next.model ?? '',
    reasoningEffort: next.reasoningEffort ?? '',
    maxOutputTokens: next.maxOutputTokens ?? 0,
    mode: next.mode ?? 'tool',
    reviewEverySteps: next.reviewEverySteps ?? 10,
  }, null, 2) + '\\n', 'utf8');""", 'saveState')

# ── 5) readView
rep("""        const readView = () => ({
          ok: true,
          config: {
            enabled: state.current.enabled,
            provider: state.current.provider ?? '',
            model: state.current.model ?? '',
            reasoningEffort: state.current.reasoningEffort ?? '',
            maxOutputTokens: state.current.maxOutputTokens ?? 0,
          },
        });""",
"""        const readView = () => ({
          ok: true,
          config: {
            enabled: state.current.enabled,
            provider: state.current.provider ?? '',
            model: state.current.model ?? '',
            reasoningEffort: state.current.reasoningEffort ?? '',
            maxOutputTokens: state.current.maxOutputTokens ?? 0,
            mode: state.current.mode ?? 'tool',
            reviewEverySteps: state.current.reviewEverySteps ?? 10,
          },
        });""", 'readView')

# ── 6) POST merged
rep("""                const merged = {
                  enabled: typeof patch.enabled === 'boolean' ? patch.enabled : state.current.enabled,""",
"""                const merged = {
                  mode: patch.mode === 'proactive' || patch.mode === 'tool' ? patch.mode : state.current.mode,
                  reviewEverySteps: typeof patch.reviewEverySteps === 'number'
                    && Number.isSafeInteger(patch.reviewEverySteps)
                    && patch.reviewEverySteps >= 1 && patch.reviewEverySteps <= 1000
                    ? patch.reviewEverySteps : (state.current.reviewEverySteps ?? 10),
                  enabled: typeof patch.enabled === 'boolean' ? patch.enabled : state.current.enabled,""", 'post-merged')

# ── 7) POST 响应
rep("""                json({
                  ok: true,
                  config: {
                    enabled: state.current.enabled,
                    provider: state.current.provider ?? '',
                    model: state.current.model ?? '',
                    reasoningEffort: state.current.reasoningEffort ?? '',
                    maxOutputTokens: state.current.maxOutputTokens ?? 0,
                  },
                });""",
"""                json({
                  ok: true,
                  config: {
                    enabled: state.current.enabled,
                    provider: state.current.provider ?? '',
                    model: state.current.model ?? '',
                    reasoningEffort: state.current.reasoningEffort ?? '',
                    maxOutputTokens: state.current.maxOutputTokens ?? 0,
                    mode: state.current.mode ?? 'tool',
                    reviewEverySteps: state.current.reviewEverySteps ?? 10,
                  },
                });""", 'post-response')

# ── 8) apply：指导段按模式 + 安装 proactive 引擎；引擎函数插在 apply 之前
old_apply = """export function apply(ctx, config = {}) {
  const resolved = loadAdvisorState(resolveConfig(config));
  const state = { current: resolved, defaults: resolveConfig(config) };
  registerAdvisorRoute(ctx, state);
  const estimator = createDefaultTokenEstimator();

  ctx.systemPrompt.section({
    name: `tool:${ADVISOR_TOOL_NAME}`,
    order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
    text: () => (state.current.enabled ? ADVISOR_GUIDANCE : ''),
    retirement: ADVISOR_GUIDANCE_RETIREMENT,
  });
"""
new_apply = """/**
 * proactive 模式引擎：统计每个会话的 assistant 步骤数，满 reviewEverySteps 就
 * 运行时主动把对话交给顾问，建议以一条 user 消息注入对话（不由主模型发起）。
 * 顾问自身的调用是独立的 prepareCall 流，不产生 assistant/message 事件，无回环。
 */
function installProactiveEngine(ctx, state, estimator) {
  const counts = new Map();
  const inFlight = new Set();
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'assistant/message') return;
    const cur = state.current;
    if (!cur.enabled || cur.mode !== 'proactive' || !cur.provider || !cur.model) return;
    const sid = session.id;
    if (inFlight.has(sid)) return;
    const steps = (counts.get(sid) ?? 0) + 1;
    if (steps < cur.reviewEverySteps) { counts.set(sid, steps); return; }
    counts.set(sid, 0);
    inFlight.add(sid);
    void runProactiveReview(ctx, state, estimator, session)
      .catch((error) => ctx.logger.warn('[advisor] proactive review failed: ' + shortReason(error)))
      .finally(() => inFlight.delete(sid));
  }, { global: true });
}

/** proactive 审阅：与工具同一条管线，建议注入为一条 user 消息。 */
async function runProactiveReview(ctx, state, estimator, session) {
  const cur = state.current;
  const messages = session.deriveMessages();
  const mainPrompt = messages
    .filter((message) => message.role === 'system')
    .flatMap((message) => message.content.filter((b) => b.type === 'text').map((b) => b.text))
    .join('\\n');
  const transcript = serializeAdvisorTranscript(
    { systemPrompt: mainPrompt, messages: messages.filter((m) => m.role !== 'system') },
    { supportsImages: false },
  );
  const limit = deadline(undefined, cur.timeoutMs, ADVISOR_TIMEOUT_CODE);
  try {
    const prepared = await ctx.llm.prepareCall(
      { provider: cur.provider, model: cur.model },
      limit.signal,
      (controls, model) => {
        const out = { ...controls };
        const effort = cur.reasoningEffort;
        if (effort) {
          const supported = model.reasoning?.efforts.find((item) => item.id === effort)?.id;
          if (supported === undefined) delete out.reasoningEffort;
          else out.reasoningEffort = supported;
        }
        return out;
      },
    );
    const assembler = new BlockAssembler();
    for await (const chunk of prepared.stream({
      ...prepared.config,
      system: ADVISOR_SYSTEM_PROMPT,
      messages: [createUserMessage({ content: transcript.content, source: { kind: 'tool-advisor' } })],
      sessionId: session.id,
      purpose: 'advisor',
      signal: limit.signal,
    })) {
      limit.signal.throwIfAborted();
      assembler.push(chunk);
    }
    const finish = assembler.finish;
    if (finish.kind !== 'stop') return '';
    const advice = extractTextContent(assembler.blocks(), { separator: '' }).trim();
    if (!advice) return '';
    const preamble = '[Proactive advisor review · ' + cur.model + ']\\n\\n';
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: preamble + advice }],
      source: {
        kind: 'tool-advisor',
        form: 'notice',
        summary: boundContextSummary('Proactive advisor review: advice was injected into the conversation'),
      },
    }), { surfaceOp: 'append' });
    ctx.logger.info('[advisor] proactive review injected (' + advice.length + ' chars)');
    return advice;
  } finally {
    limit[Symbol.dispose]();
  }
}

export function apply(ctx, config = {}) {
  const resolved = loadAdvisorState(resolveConfig(config));
  const state = { current: resolved, defaults: resolveConfig(config) };
  registerAdvisorRoute(ctx, state);
  const estimator = createDefaultTokenEstimator();

  ctx.systemPrompt.section({
    name: `tool:${ADVISOR_TOOL_NAME}`,
    order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
    text: () => (state.current.enabled && state.current.mode !== 'proactive' ? ADVISOR_GUIDANCE : ''),
    retirement: ADVISOR_GUIDANCE_RETIREMENT,
  });
  installProactiveEngine(ctx, state, estimator);
"""
rep(old_apply, new_apply, 'apply+engine')

open(p, 'w', encoding='utf-8').write(s)
print('index.js patched: mode/reviewEverySteps/proactive engine')
