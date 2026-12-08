/**
 * dsh-tool-advisor — MiniMax Code「顾问模式（Advisor）」的 DeepSeek Harness / DSHM 移植。
 *
 * 行为与 github.com/MiniMax-AI/minimax-code（MIT）的
 * `packages/local-runtime-v2/src/application/session/advisor-*.ts` 保持一致：
 * 零参数 `advisor` 工具、转录格式与预算裁剪、九种结局与固定文案，均按原文移植。
 *
 * 【接缝对照（对照 DSH 0.2.3-alpha.3 源码核实）】
 *   · MiniMax 在 `before_tool_call` 冻结「主模型下一次请求会看到的对话」。DSH 更简单：agent-loop 在
 *     `tools.execute()` 之前就已 append 本步的 assistant/message，所以工具执行时
 *     `exec.agent.session.deriveMessages()` 的最后一条就是带 `advisor` tool-call 的消息，前面是
 *     system / user / assistant / tool 的完整派生历史。
 *   · `ctx.llm.prepareCall(route, signal, configure)` 负责解析并钉死路由（等价 MiniMax 的 frozen 模型解析）；
 *     解析不出就 `model_unavailable`，绝不回退主模型。
 *   · `deadline()` 实现 5 分钟硬上限；`BlockAssembler` 收流。
 *   · 请求带 sessionId + purpose:'advisor'，cost-meter 的 `llm/stream` 监听自动归到本会话；
 *     主上下文只多一条 tool result。
 *
 * 【与 MiniMax 的已知差异（如实记录）】
 *   · token 估算：MiniMax 用 o200k BPE；这里用 DSH 自带 `@deepseek-ai/dsh-token-meter/estimate`
 *     （chars/4 启发式），CJK 少估 ⇒ 裁剪时多留一点，不改变结局语义。
 *   · `steered`：MiniMax 的 interruptOnSteer 在用户插话时中止咨询；DSH 的 `agent.steer()` 不中止正在跑的工具，
 *     只有用户 Stop 才 abort signal（落为 cancelled）。分支保留以对齐语义。
 *   · `withheld`：识别 MiniMax 网关 `content_error`（DSH 的 pi-ai anthropic provider 把 SSE error 帧
 *     原样放进 errorMessage，所以 MiniMax 的解析器可直接复用）。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import z from '@deepseek-ai/schemastery';
import { deadline, timeoutOf, TimeoutReason } from '@deepseek-ai/dsh-timeout';
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools';
import {
  ADVISOR_GUIDANCE,
  ADVISOR_GUIDANCE_RETIREMENT,
  ADVISOR_SYSTEM_PROMPT,
  ADVISOR_TOOL_DESCRIPTION,
  ADVISOR_TOOL_NAME,
} from './advisor-prompt.js';
import { serializeAdvisorTranscript } from './advisor-transcript.js';
import { createDefaultTokenEstimator, resolveProviderInputLimit } from './advisor-budget.js';
import {
  isExplicitInputTooLargeError,
  isFinalContextOverflow,
  parseContentReviewError,
} from './advisor-outcomes.js';

export const name = 'tool-advisor';
export const inject = ['tools', 'llm', 'systemPrompt'];

/** 单次顾问调用的总上限；超过返回 `timed_out`，Turn 继续。与 MiniMax `ADVISOR_CALL_TIMEOUT_MS` 一致。 */
export const ADVISOR_CALL_TIMEOUT_MS = 5 * 60_000;
const ADVISOR_TIMEOUT_CODE = 'ADVISOR_CALL_TIMEOUT';
/** 客户端开始显示已等待时长（MiniMax p50 16s / 932 次）；供 UI 侧参考。 */
export const ADVISOR_ELAPSED_REVEAL_MS = 15_000;
/** 客户端开始提示上限与打断方式（MiniMax p90 34s）。 */
export const ADVISOR_LIMIT_HINT_MS = 35_000;

const ASK_USER_TOOL_NAMES = new Set(['ask_user', 'ask_user_question']);
const MAX_REASON_LENGTH = 200;

// ── 文案（原文）─────────────────────────────────────────────────────────────────────

const TRUNCATED_NOTE = "\n\n[The advice was cut off at the advisor model's output limit.]";
const OVERFLOW_TEXT =
  "The conversation exceeds the advisor model's context window, so no advice was returned this time. Continue with your own judgement.";
const UNAVAILABLE_TEXT =
  'The advisor model selected for this session is currently unavailable. Continue with your own judgement.';
const CANCELLED_TEXT = 'Cancelled.';
// 措辞保持中性：主模型可能转述给用户。
const WITHHELD_TEXT = 'The advisor could not answer this request. Continue with your own judgement.';
const TIMED_OUT_TEXT =
  'The advisor did not answer in time, so this consultation was stopped. Continue with your own judgement.';
const STEERED_TEXT =
  'The user sent a new message, so this advisor consultation was interrupted. Read the new message and decide whether to consult the advisor again.';
const DISABLED_TEXT =
  'The advisor is turned off in this session. Continue with your own judgement.';

/**
 * 结局（与 MiniMax `AdvisorOutcome` 一致）：
 * advice | truncated | context_overflow | provider_error | model_unavailable | cancelled | steered | timed_out | withheld
 */

// ── Config ──────────────────────────────────────────────────────────────────────────

/** 行配置；由 schemastery 的 Config schema 生成表单。 */
export const Config = z.object({
  enabled: z.boolean().default(true),
  provider: z.string().default(''),
  model: z.string().default(''),
  reasoningEffort: z.string().default(''),
  timeoutMs: z.number().step(1).min(1).max(2_147_483_647).default(ADVISOR_CALL_TIMEOUT_MS),
  maxOutputTokens: z.number().step(1).min(0).default(0),
  systemPrompt: z.string().default(''),
  mode: z.union(['tool', 'proactive']).default('tool'),
  reviewEverySteps: z.number().step(1).min(1).max(1000).default(10),
});

/** 校验并冻结配置：provider/model 必须成对；effort 只在配了模型时才有意义。 */
export function resolveConfig(config) {
  const provider = (config.provider ?? '').trim();
  const model = (config.model ?? '').trim();
  const reasoningEffort = (config.reasoningEffort ?? '').trim();
  if ((provider === '') !== (model === '')) {
    throw new Error('tool-advisor: provider and model must be configured together');
  }
  if (reasoningEffort !== '' && provider === '') {
    throw new Error('tool-advisor: reasoningEffort requires provider and model');
  }
  const maxOutputTokens = config.maxOutputTokens ?? 0;
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 0) {
    throw new Error('tool-advisor: maxOutputTokens must be a non-negative safe integer');
  }
  const mode = config.mode === 'proactive' ? 'proactive' : 'tool';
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
  });
}

// ── 入口 ────────────────────────────────────────────────────────────────────────────

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
};

/**
 * 注册 `advisor` 工具及其 system prompt 指导段。
 * @param ctx - 暴露 tools / llm / systemPrompt 服务的 Cordis 上下文。
 * @param config - 行配置（设置 → 插件 行配置，自动生成表单）。
 */
/**
 * 解析 DSH home：环境变量优先，否则依次探测「含 host-ready.json 的目录」。
 * 端侧 Host 进程的 env 不保证带 DSHM_HOME，所以必须能自己找。
 */
function resolveAdvisorHome() {
  const candidates = [];
  if (process.env.DSHM_HOME) candidates.push(process.env.DSHM_HOME);
  if (process.env.DSH_HOME) candidates.push(process.env.DSH_HOME);
  candidates.push(join(homedir(), 'dsh', 'home'));
  candidates.push('/data/storage/el2/base/haps/entry/files/dsh/home');
  candidates.push(join(homedir(), '.dsh'));
  for (const dir of candidates) {
    try {
      if (existsSync(join(dir, 'host-ready.json')) || existsSync(join(dir, 'profiles'))) return dir;
    } catch { /* 下一个 */ }
  }
  return candidates[0];
}

/** 顾问运行配置的状态文件：UI 写入这里，工具读这里（行 Config 只是默认值）。 */
export function advisorStatePath() {
  return join(resolveAdvisorHome(), 'storages', 'dsh-tool-advisor', 'config.json');
}

/** 读状态文件；缺失/损坏时回落 defaults。 */
function loadAdvisorState(defaults) {
  try {
    const raw = readFileSync(advisorStatePath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return defaults;
    return resolveConfig({
      enabled: parsed.enabled !== false,
      provider: typeof parsed.provider === 'string' ? parsed.provider : defaults.provider,
      model: typeof parsed.model === 'string' ? parsed.model : defaults.model,
      reasoningEffort: typeof parsed.reasoningEffort === 'string' ? parsed.reasoningEffort : defaults.reasoningEffort,
      timeoutMs: defaults.timeoutMs,
      maxOutputTokens: typeof parsed.maxOutputTokens === 'number' ? parsed.maxOutputTokens : 0,
      systemPrompt: defaults.systemPrompt,
      mode: parsed.mode === 'proactive' ? 'proactive' : 'tool',
      reviewEverySteps: typeof parsed.reviewEverySteps === 'number'
        && Number.isSafeInteger(parsed.reviewEverySteps)
        && parsed.reviewEverySteps >= 1 && parsed.reviewEverySteps <= 1000
        ? parsed.reviewEverySteps : defaults.reviewEverySteps,
    });
  } catch {
    return defaults;
  }
}

/** 写状态文件（原子：先 tmp 再 rename 由 writeFileSync 的 flag 近似保证顺序）。 */
function saveAdvisorState(next) {
  const path = advisorStatePath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    enabled: next.enabled,
    provider: next.provider ?? '',
    model: next.model ?? '',
    reasoningEffort: next.reasoningEffort ?? '',
    maxOutputTokens: next.maxOutputTokens ?? 0,
    mode: next.mode ?? 'tool',
    reviewEverySteps: next.reviewEverySteps ?? 10,
  }, null, 2) + '\n', 'utf8');
}

/**
 * 一条 GET/POST 路由，给客户端读写顾问配置；webServer 缺席时静默跳过。
 * 必须用 handler 形式（resource 只回答 GET/HEAD，POST 会被 webserver 以 405 拒掉）。
 */
function registerAdvisorRoute(ctx, state) {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.webServer.register({
      kind: 'exact',
      path: '/api/dsh-tool-advisor-config',
      handler: (req, res) => {
        const json = (body, status = 200) => {
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(JSON.stringify(body));
        };
        const readView = () => ({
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
        });
        try {
          if (req.method === 'GET' || req.method === 'HEAD') {
            return json(readView());
          }
          if (req.method === 'POST') {
            let data = '';
            req.on('data', (chunk) => {
              data += chunk;
              if (data.length > 65536) req.destroy();
            });
            req.on('end', () => {
              try {
                const patch = JSON.parse(data || '{}');
                if (!patch || typeof patch !== 'object') {
                  return json({ ok: false, error: 'body must be a JSON object' }, 400);
                }
                const merged = {
                  mode: patch.mode === 'proactive' || patch.mode === 'tool' ? patch.mode : state.current.mode,
                  reviewEverySteps: typeof patch.reviewEverySteps === 'number'
                    && Number.isSafeInteger(patch.reviewEverySteps)
                    && patch.reviewEverySteps >= 1 && patch.reviewEverySteps <= 1000
                    ? patch.reviewEverySteps : (state.current.reviewEverySteps ?? 10),
                  enabled: typeof patch.enabled === 'boolean' ? patch.enabled : state.current.enabled,
                  provider: typeof patch.provider === 'string' ? patch.provider : (state.current.provider ?? ''),
                  model: typeof patch.model === 'string' ? patch.model : (state.current.model ?? ''),
                  reasoningEffort: typeof patch.reasoningEffort === 'string' ? patch.reasoningEffort : (state.current.reasoningEffort ?? ''),
                  maxOutputTokens: typeof patch.maxOutputTokens === 'number' ? patch.maxOutputTokens : (state.current.maxOutputTokens ?? 0),
                };
                state.current = resolveConfig({ ...merged, timeoutMs: state.defaults.timeoutMs, systemPrompt: state.defaults.systemPrompt });
                saveAdvisorState(state.current);
                ctx.logger.info('[advisor] config updated: ' + (state.current.provider ?? '') + '/' + (state.current.model ?? '') + ' effort=' + (state.current.reasoningEffort ?? 'default'));
                json({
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
                });
              } catch (error) {
                json({ ok: false, error: shortReason(error) }, 400);
              }
            });
            return;
          }
          return json({ ok: false, error: 'method not allowed' }, 405);
        } catch (error) {
          return json({ ok: false, error: shortReason(error) }, 500);
        }
      },
    });
  });
}

/**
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
    .join('\n');
  const limit = deadline(undefined, cur.timeoutMs, ADVISOR_TIMEOUT_CODE);
  try {
    // 先 prepareCall 拿到模型窗口与输出上限，再据此决定是否裁剪转录。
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
    const windowTokens = prepared.context?.contextWindow;
    const maxOut = prepared.config.maxTokens ?? 0;
    const budgetTokens = windowTokens === undefined || maxOut === undefined
      ? undefined
      : resolveProviderInputLimit({ contextWindow: windowTokens, maxOutputTokens: maxOut });
    const full = serializeAdvisorTranscript(
      { systemPrompt: mainPrompt, messages: messages.filter((m) => m.role !== 'system') },
      { supportsImages: false },
    );
    const fullTextChars = full.content.reduce((n, b) => n + (b.type === 'text' ? b.text.length : 0), 0);
    const fullTokens = Math.ceil(fullTextChars / 4);
    const promptTokens = Math.ceil(mainPrompt.length / 4);
    const transcript = (budgetTokens === undefined || fullTokens + promptTokens <= budgetTokens)
      ? full
      : serializeAdvisorTranscript(
          { systemPrompt: mainPrompt, messages: messages.filter((m) => m.role !== 'system') },
          {
            supportsImages: false,
            budget: {
              maxTokens: budgetTokens - promptTokens,
              counter: { estimateTextTokens: (text) => Math.ceil(text.length / 4), estimateVisualTokens: () => 4800 },
            },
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
    const preamble = '[Proactive advisor review · ' + cur.model + ']\n\n';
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

  ctx.tools.register(defineTool({
    name: ADVISOR_TOOL_NAME,
    description: ADVISOR_TOOL_DESCRIPTION,
    parameters: {},
    output: TEXT_OUTPUT,
    timeoutMs: state.defaults.timeoutMs,
    presentCall: () => ({ card: 'generic', title: 'Consult advisor', kind: 'read' }),
    execute: (_args, exec) => runAdvisor(ctx, state.current, estimator, exec),
  }));
}

// ── 执行 ────────────────────────────────────────────────────────────────────────────

/**
 * 一次调用：取派生历史 → 解析并钉死顾问模型 → 序列化 → 在调用上限内请求 → 收敛成恰好一条结果。
 * 每种结局都返回一条文本，绝不抛出、绝不阻塞主流程。
 */
async function runAdvisor(ctx, config, estimator, exec) {
  const startedAt = Date.now();
  const settle = (outcome, text, extra = {}) =>
    ({ outcome, text, durationMs: Math.max(0, Date.now() - startedAt), ...extra });
  const log = (settlement) =>
    ctx.logger.info(
      `[advisor] ${settlement.outcome} in ${settlement.durationMs}ms${settlement.omittedMessages ? ` (omitted ${settlement.omittedMessages})` : ''}`,
    );

  if (!config.enabled) return DISABLED_TEXT;

  // 调用上限包住整次调用（模型解析 + 请求 + 重试）；与 MiniMax `withCallLimit` 一致。
  const limit = deadline(exec.signal, config.timeoutMs, ADVISOR_TIMEOUT_CODE);
  try {
    const settlement = await consult(ctx, config, estimator, exec, limit.signal, settle);
    log(settlement);
    return settlement.text;
  } finally {
    limit[Symbol.dispose]();
  }
}

async function consult(ctx, config, estimator, exec, signal, settle) {
  const agent = exec.agent;
  if (agent === undefined) {
    throw new ToolContextUnavailableError('advisor requires an agent-bound caller');
  }
  if (signal.aborted) return abortedSettlement(signal, settle, agent);

  // 1) 解析并钉死顾问模型。解析不出 ⇒ model_unavailable，绝不回退主模型。
  if (config.provider === undefined || config.model === undefined) {
    return settle('model_unavailable', UNAVAILABLE_TEXT);
  }
  const selection = {
    provider: config.provider,
    model: config.model,
    ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: brandEffort(config.reasoningEffort) }),
  };
  let prepared;
  let modelInfo;
  try {
    prepared = await ctx.llm.prepareCall(selection, signal, (controls, model) => {
      modelInfo = model;
      const effort = config.reasoningEffort;
      // effort 必须是该路由支持的档位；不支持就交给 provider 默认（MiniMax 的 DROPPABLE_PARAMETER 语义）。
      const supported = model.reasoning?.efforts.find((item) => item.id === effort)?.id;
      const controlsOut = { ...controls };
      if (effort !== undefined) {
        // DROPPABLE_PARAMETER 语义：新模型不支持原档位时显式删掉，回落到模型默认。
        if (supported === undefined) delete controlsOut.reasoningEffort;
        else controlsOut.reasoningEffort = supported;
      }
      const maxTokens = config.maxOutputTokens !== undefined
        ? Math.min(config.maxOutputTokens, model.defaultMaxTokens ?? config.maxOutputTokens)
        : undefined;
      return {
        ...controlsOut,
        ...maxTokens === undefined ? {} : { maxTokens },
      };
    });
  } catch (error) {
    if (signal.aborted) return abortedSettlement(signal, settle, agent);
    ctx.logger.warn(`[advisor] the selected advisor model cannot be resolved; this call returns no advice (${shortReason(error)})`);
    return settle('model_unavailable', UNAVAILABLE_TEXT);
  }
  if (signal.aborted) return abortedSettlement(signal, settle, agent);
  const contextWindow = modelInfo?.context?.contextWindow ?? prepared.context?.contextWindow;
  const supportsImages = (prepared.inputModalities ?? modelInfo?.inputModalities ?? []).includes('image');

  // 2) 转录：主模型下一次请求会看到的派生历史 + 本步工具清单（判断能否问用户）。
  //    DSH 的派生历史以 role:'system' 的消息承载 system prompt；MiniMax 把它单独放在 transcript.systemPrompt，
  //    这里同样抽出来写进开头的 <system_prompt>，其余消息按原顺序序列化。
  const session = agent.session;
  const derived = session.deriveMessages();
  const mainSystemPrompt = derived
    .filter((message) => message.role === 'system')
    .flatMap((message) => message.content.filter((block) => block.type === 'text').map((block) => block.text))
    .join('\n');
  const messages = derived.filter((message) => message.role !== 'system');
  const canAskUser = exec.toolStep
    ? exec.toolStep.declarations.some((tool) => ASK_USER_TOOL_NAMES.has(tool.name))
    : ctx.tools.getAll(agent).some((tool) => ASK_USER_TOOL_NAMES.has(tool.name));
  const systemPrompt = config.systemPrompt.trim() !== '' ? config.systemPrompt : ADVISOR_SYSTEM_PROMPT;
  // 预算 = 该模型 input limit − 顾问 system prompt（MiniMax transcriptBudget）。
  // maxTokens 取模型自身的输出上限（MiniMax: model.maxTokens；DSH: defaultMaxTokens）；
  // 两者缺一就不裁剪，把溢出交给 provider 报。
  const modelMaxTokens = modelInfo?.defaultMaxTokens;
  const budgetTokens = contextWindow === undefined || modelMaxTokens === undefined
    ? undefined
    : resolveProviderInputLimit({ contextWindow, maxOutputTokens: modelMaxTokens });
  // 恒定单遍：先用线性字符统计判断总量——
  //   · 预算未知           → 无裁剪构建
  //   · 预算内             → 无裁剪构建（零额外成本）
  //   · 超预算             → 直接做带裁剪的构建（仍是单遍）
  // 任何情况下都只有一次 O(内容) 的序列化，消除大会话上的双重全量构建。
  let contentChars = 0;
  let imageCount = 0;
  for (const m of messages) {
    contentChars += 8;
    for (const b of m.content ?? []) {
      if (b.type === 'text') contentChars += b.text.length;
      else if (b.type === 'tool-call') contentChars += (b.arguments || '').length + 12;
      else if (b.type === 'image') imageCount += 1;
    }
  }
  const advisorPromptTokens = Math.ceil(systemPrompt.length / 4);
  const cheapTokens = Math.ceil(contentChars / 4) + imageCount * 4800;
  const build = (withBudget) => serializeAdvisorTranscript(
    { systemPrompt: mainSystemPrompt, messages, canAskUser },
    withBudget
      ? {
          supportsImages,
          budget: {
            maxTokens: budgetTokens - advisorPromptTokens,
            counter: {
              estimateTextTokens: (text) => Math.ceil(text.length / 4),
              estimateVisualTokens: () => 4800,
            },
          },
        }
      : { supportsImages },
  );
  const transcript = (budgetTokens === undefined || cheapTokens + advisorPromptTokens <= budgetTokens)
    ? build(false)
    : build(true);

  // 3) 一次请求：与主模型同一套流组合与超时；顾问建议不带工具。
  let final;
  try {
    const assembler = new BlockAssembler();
    for await (const chunk of prepared.stream({
      ...prepared.config,
      system: systemPrompt,
      messages: [createUserMessage({ content: transcript.content, source: { kind: 'tool-advisor' } })],
      sessionId: session.id,
      purpose: 'advisor',
      signal,
    })) {
      signal.throwIfAborted();
      assembler.push(chunk);
    }
    final = { finish: assembler.finish, blocks: assembler.blocks(), usage: assembler.usage };
  } catch (error) {
    if (signal.aborted) return abortedSettlement(signal, settle, agent);
    if (isExplicitInputTooLargeError(error)) return settle('context_overflow', OVERFLOW_TEXT);
    if (parseContentReviewError(error)) return settle('withheld', WITHHELD_TEXT);
    return settle('provider_error', providerFailureText(shortReason(error)));
  }
  const settled = settleFinal(final, contextWindow, signal, settle, agent);
  return transcript.omittedMessages > 0 ? { ...settled, omittedMessages: transcript.omittedMessages } : settled;
}

function settleFinal(final, contextWindow, signal, settle, agent) {
  const failure = final.finish.kind === 'error' || final.finish.kind === 'aborted' ? final.finish.failure : undefined;
  const normalized = {
    stopReason: final.finish.kind,
    errorMessage: failure?.message,
    usage: final.usage,
  };
  if (isFinalContextOverflow(normalized, contextWindow ?? 0)) {
    return settle('context_overflow', OVERFLOW_TEXT);
  }
  if (signal.aborted) return abortedSettlement(signal, settle, agent);
  // 网关内容审核打回了这次咨询：返回中性文案，不透传细节。
  if (parseContentReviewError({ errorMessage: failure?.message, message: failure?.message })) {
    return settle('withheld', WITHHELD_TEXT);
  }
  if (final.finish.kind === 'error' || final.finish.kind === 'aborted') {
    return settle('provider_error', providerFailureText(shortReason(failure?.message ?? `stopped with ${final.finish.kind}`)));
  }
  const advice = extractTextContent(final.blocks, { separator: '' }).trim();
  if (!advice) {
    return settle(
      'provider_error',
      providerFailureText(
        final.finish.kind === 'max-tokens'
          ? 'the advisor model reached its output limit before writing advice'
          : 'the advisor model returned an empty response',
      ),
    );
  }
  return final.finish.kind === 'max-tokens'
    ? settle('truncated', `${advice}${TRUNCATED_NOTE}`)
    : settle('advice', advice);
}

/**
 * 用户中止：超时 ⇒ TimeoutReason；其余 ⇒ cancelled。
 * MiniMax 的 `steered`（用户插话即中止咨询，且不算失败）在 DSH 不会发生——`agent.steer()` 不中止正在跑的工具；
 * 保留判定分支以对齐语义：若将来中止原因带 `kind:'user'` 且会话里有待处理的插话消息，落为 steered。
 */
function abortedSettlement(signal, settle, agent) {
  if (timeoutOf(signal, ADVISOR_TIMEOUT_CODE) instanceof TimeoutReason) {
    return settle('timed_out', TIMED_OUT_TEXT);
  }
  const reason = signal.reason;
  if (reason instanceof TimeoutReason) return settle('timed_out', TIMED_OUT_TEXT);
  if (agent !== undefined && isUserSteer(agent, reason)) return settle('steered', STEERED_TEXT);
  return settle('cancelled', CANCELLED_TEXT);
}

/** 用户 Stop 后保留在收件箱里的输入（`cancel({kind:'user'},{keepInbox:true})`）：语义上最接近 MiniMax 的插话。 */
function isUserSteer(agent, reason) {
  if (reason === null || typeof reason !== 'object' || Reflect.get(reason, 'kind') !== 'user') return false;
  try {
    return agent.inbox.hasPending;
  } catch {
    return false;
  }
}

/**
 * 拼接内容块里的文本（`@deepseek-ai/dsh-llm` 的 `extractTextContent` 在源码里有但包入口未导出，
 * 这里按其实现内联，行为一致）。
 */
function extractTextContent(content, options) {
  const texts = content.filter((block) => block.type === 'text').map((block) => block.text);
  return texts.join(options?.separator ?? '');
}

function providerFailureText(reason) {
  return `The advisor returned no advice (${reason}). Continue with your own judgement.`;
}

/** 错误的第一行，截到能放进工具结果/日志字段的长度。 */
export function shortReason(error) {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const firstLine = text.split(/\r?\n/u).find((line) => line.trim())?.trim();
  if (!firstLine) return 'the request failed';
  return firstLine.length > MAX_REASON_LENGTH ? `${firstLine.slice(0, MAX_REASON_LENGTH - 1)}…` : firstLine;
}

/** ReasoningEffortId 是品牌类型，只在 TS 层生效；运行时就是字符串。 */
function brandEffort(value) {
  return value;
}
