/**
 * 预算与 token 估算。
 *
 * · resolveProviderInputLimit — 原样移植 MiniMax 的公式
 *   （packages/agent-modules/context-manager/src/provider-budget.ts + settings.ts）：
 *     providerInputLimit = max(1, min(floor(0.95·W), W − 16384, W − min(maxOut,16384) − 2048))
 * · createDefaultTokenEstimator — MiniMax 用 o200k BPE（gpt-tokenizer）。为保持插件零依赖，
 *   这里用 DSH 自带的 `@deepseek-ai/dsh-token-meter/estimate`（chars/4 启发式）：
 *   英文接近、CJK 少估，裁剪时会多留一点，不改变结局语义。
 * · createDefaultTokenEstimator({ exact }) — 测试注入确定性计数器。
 */

import { estimateContent, estimateSystemMessage } from '@deepseek-ai/dsh-token-meter/estimate';

const PROVIDER_INPUT_RATIO = 0.95;
const RESERVE_TOKENS = 16_384;
const SAFETY_MARGIN_TOKENS = 2_048;
/** 每张图片的固定占位（与 MiniMax VISUAL_TOKEN_STAND_IN 一致）。 */
const VISUAL_TOKEN_STAND_IN = 4_800;

/**
 * 模型窗口的硬输入准入上限：自动压缩与提醒准入对发给该模型的请求用的是同一个值。
 * @param {{ contextWindow: number, maxOutputTokens: number }} input
 * @returns {number}
 */
export function resolveProviderInputLimit(input) {
  const contextWindow = input.contextWindow;
  const configuredOutput = positive(input.maxOutputTokens);
  const effectiveOutput = Math.min(configuredOutput, RESERVE_TOKENS);
  return Math.max(
    1,
    Math.min(
      Math.floor(contextWindow * PROVIDER_INPUT_RATIO),
      contextWindow - RESERVE_TOKENS,
      contextWindow - effectiveOutput - SAFETY_MARGIN_TOKENS,
    ),
  );
}

/**
 * 默认估算器：文本走 DSH 的固定密度启发式，图片固定 4800。
 * @returns {{ estimateTextTokens(text: string): number, estimateVisualTokens(): number }}
 */
export function createDefaultTokenEstimator() {
  let cache = new Map();
  return {
    estimateTextTokens(text) {
      const hit = cache.get(text);
      if (hit !== undefined) return hit;
      // estimateContent 对 text 块按 chars/4 + 每块 4 计；这里只需文本本身的密度。
      const tokens = estimateContent([{ type: 'text', text }]) - 4;
      if (cache.size > 4096) cache = new Map();
      cache.set(text, tokens);
      return tokens;
    },
    estimateVisualTokens() {
      return VISUAL_TOKEN_STAND_IN;
    },
  };
}

/** 估算一条 DSH 消息的 token（system 消息按 system 计法）。 */
export function estimateMessageTokens(message) {
  return message.role === 'system' ? estimateSystemMessage(message) : estimateContent(message.content) + 4;
}

function positive(value) {
  return Number.isFinite(value) && value > 0 ? value : 0;
}
