export const FREE_PRICE_LABEL = 'free';
export const DEFAULT_MODEL_ID = 'SCNet-Max';
export const DEFAULT_BASE_URL = 'https://api.scnet.cn/api/llm/v1';

/** Magpie 的 off 对应 SCNet 的 none，其余档位使用同名值。 */
export const THINKING_LEVEL_MAP = Object.freeze({
  off: 'none',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
});

export function buildModel(meta) {
  const contextWindow = meta.contextWindow;
  return {
    id: meta.id,
    name: meta.name || meta.id,
    // 元数据里没写的不替模型声明：网关新上、目录里没有的 id 此前被写成 1M 上下文 + reasoning，
    // 让付费模型看起来也不花钱、思考能力凭空出现。
    ...(contextWindow && { contextWindow }),
    ...(contextWindow && meta.maxTokens && { maxTokens: Math.min(meta.maxTokens, contextWindow) }),
    input: meta.input?.length ? [...meta.input] : ['text'],
    // SCNet-Max 标记为 levels，即使目录中的 reasoning 是 false 也支持思考档位。
    reasoning: meta.thinkingMode === 'levels' || meta.reasoning === true,
  };
}
