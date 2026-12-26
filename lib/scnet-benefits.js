// SCNet 每日活动与免费额度查询，由 Magpie 按账号调用。

import { normalizeCookies, platformRequest } from './scnet-platform.js';
import { DEFAULT_MODEL_ID } from './scnet-models.js';

const MAX_ACTIVITY_PAGES = 10;
const ACTIVITY_PAGE_SIZE = 20;
const REQUEST_TIMEOUT_MS = 20_000;
const CREDITS_TIMEOUT_MS = 15_000;

/** 额度统计接口每页条数与最多翻页数（每页 20 条，上限 500 条额度包）。 */
const STATISTICS_PAGE_SIZE = 20;
const MAX_STATISTICS_PAGES = 25;

/**
 * 平台改版时同一含义的字段换过名字。官方前端读取一条额度包时会把候选名都试一遍，
 * 这里照做，避免再因为一个字段改名就整条查询失败。
 */
const BALANCE_KEYS = ['balance', 'remaining', 'remainCount', 'remainingCount'];
const TOTAL_KEYS = ['purchaseCount', 'total', 'quota', 'totalCount'];
const EXPIRE_KEYS = ['expireTime', 'expirationTime', 'endTime', 'invalidTime'];
const STATUS_KEYS = ['status', 'resourceStatus', 'state'];
const MODELS_KEYS = ['models', 'modelList', 'availableModels', 'resourceIds', 'modelIds'];
/** 这些状态的额度包已失效，其余状态视为生效（与官方前端的判断一致）。 */
const INACTIVE_STATUSES = new Set(['expired', 'disable', 'disabled', 'invalid', 'inactive']);
/** `resourceId` 为该值（不分大小写）的额度包对所有模型通用。 */
const ALL_MODELS_RESOURCE = 'LLMAPI';
/** 通用额度包在 `activeList` 里使用的模型名，不应与任何真实模型 id 冲突。 */
export const ALL_MODELS = '*';

/** 依次尝试候选字段，返回第一个存在且非空的值。 */
function pickField(record, keys) {
  for (const key of keys) {
    const value = record?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

function normalizeStatus(record) {
  return String(pickField(record, STATUS_KEYS) ?? '').trim().toLowerCase();
}

/** 额度包适用的模型列表；通用包返回空数组。 */
function packageModels(record) {
  const raw = pickField(record, MODELS_KEYS);
  // 字符串形式为逗号分隔；`"all"` 表示通用包，由 isAllModelsPackage 识别。
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string' && raw.trim().toLowerCase() !== 'all') list = raw.split(',');
  return [...new Set(list
    .map((entry) => cleanText(typeof entry === 'string' ? entry : entry?.name ?? entry?.modelName ?? entry?.id))
    .filter(Boolean))];
}

/** 与官方前端一致：适用于全部模型的额度包。 */
function isAllModelsPackage(record) {
  const scope = String(pickField(record, ['modelScope', 'scope', 'availableModelScope']) ?? '').toLowerCase();
  const models = pickField(record, MODELS_KEYS);
  return record?.allModels === true
    || ['all', 'all_models', 'all-models', 'global'].includes(scope)
    || String(models ?? '').trim().toLowerCase() === 'all'
    || String(record?.resourceId ?? '').trim().toUpperCase() === ALL_MODELS_RESOURCE;
}

/**
 * 把平台返回的一条额度包整理成 `activeList` 条目。
 *
 * 指定了模型范围的包会拆成每个模型一条；通用包（全部模型可用）产出一条模型名为
 * `ALL_MODELS` 的条目。余额或总量读不出来、状态已失效或已过期的包直接丢弃。
 */
function normalizePackages(record) {
  if (!record || typeof record !== 'object') return [];
  const balance = parseNonNegativeNumber(pickField(record, BALANCE_KEYS));
  const purchaseCount = parseNonNegativeNumber(pickField(record, TOTAL_KEYS));
  if (balance === undefined || purchaseCount === undefined) return [];
  const status = normalizeStatus(record);
  if (INACTIVE_STATUSES.has(status)) return [];
  const expireTime = cleanText(pickField(record, EXPIRE_KEYS));
  const expireMs = parsePlatformTimestamp(expireTime);
  if (expireMs !== undefined && expireMs <= Date.now()) return [];
  const base = {
    id: String(record.id || ''),
    balance,
    purchaseCount,
    validTime: cleanText(record.validTime),
    expireTime,
  };
  if (isAllModelsPackage(record)) return [{ ...base, model: ALL_MODELS }];
  const models = packageModels(record);
  if (models.length > 0) return models.map((model) => ({ ...base, model }));
  return [{ ...base, model: cleanText(record.resourceId) || '未知模型' }];
}

/**
 * 解析平台时间字符串为毫秒时间戳。
 * 平台返回的 `2026-12-15T23:59:59` / `2026-12-15 23:59:59` 不带时区后缀，按东八区（+08:00）解析。
 */
export function parsePlatformTimestamp(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const s = raw.trim();
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)
    ? `${s.replace(' ', 'T')}+08:00`
    : s;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * 解析 `redeem-status` 单条返回：
 *   - 布尔值直接返回；
 *   - 对象中 `status === 20` 表示已领取，`status === 0` 表示未领取；
 *   - 其它未知状态返回 `undefined`。
 */
export function parseClaimedStatus(entry) {
  if (typeof entry === 'boolean') return entry;
  if (!entry || typeof entry !== 'object') return undefined;
  if (entry.status === 0) return false;
  if (entry.status === 20) return true;
  return undefined;
}

function isSuccessCode(code) {
  if (code === undefined || code === null) return false;
  const s = String(code);
  return s === '0' || s === '200';
}

function parseNonNegativeNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

function cleanText(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 调用 `/acx/...` 活动接口并统一解包。
 */
async function callAcx(path, { method = 'POST', cookies, body, signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const validCookies = normalizeCookies(cookies);
  if (!validCookies) return { ok: false, reason: 'no-session', error: '还没有平台登录会话' };
  try {
    const result = await platformRequest(`/acx${path}`, {
      method,
      cookies: validCookies,
      body,
      signal,
      timeoutMs,
    });
    if (result.status === 401) {
      return { ok: false, reason: 'expired', error: '平台登录会话已过期，请重新登录' };
    }
    const payload = result.body;
    if (
      result.status !== 200 ||
      !payload ||
      typeof payload !== 'object' ||
      payload.code === undefined ||
      payload.code === null
    ) {
      const fallbackMsg =
        (payload && typeof payload === 'object' && (payload.message || payload.msg)) || `HTTP ${result.status}`;
      return { ok: false, reason: 'invalid-response', error: String(fallbackMsg) };
    }
    if (String(payload.code) === '401') {
      return { ok: false, reason: 'expired', error: '平台登录会话已过期，请重新登录' };
    }
    if (!isSuccessCode(payload.code)) {
      return {
        ok: false,
        reason: 'rejected',
        code: String(payload.code),
        error: String(payload.message || payload.msg || `平台返回错误（code=${payload.code}）`),
      };
    }
    return { ok: true, data: payload.data };
  } catch (error) {
    return {
      ok: false,
      reason: 'network',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 归一化单条活动记录，只保留界面需要展示的安全字段。 */
function normalizeActivity(record) {
  if (!record || typeof record !== 'object') return undefined;
  const id = cleanText(record.marketActivityId);
  if (!id || record.status !== 'enable') return undefined;
  return {
    id,
    name: cleanText(record.activityName) || id,
    title: cleanText(record.activityGoals) || cleanText(record.activityName) || id,
    description: cleanText(record.plainActivityContent),
    badge: cleanText(record.contentLinkExtra),
    notice: cleanText(record.contentLinkExtra2),
    startTime: cleanText(record.activityTime),
    endTime: cleanText(record.endTime),
    hasResource: record.hasResource === true,
    eligible: record.eligible === true,
    eligibilityReason: cleanText(record.eligibilityReason),
  };
}

/**
 * 判断一条活动是否为「每日免费领 Token（SCNet-Max）」活动。
 *
 * 插件只保留每日免费领取 SCNet-Max Tokens 活动，过滤双十一等其他促销活动；
 * 按语义特征匹配而非写死 activityId，避免平台续期换 ID 后失效。
 */
export function isDailyTokenActivity(activity) {
  if (!activity || activity.hasResource !== true) return false;
  const badge = activity.badge || '';
  const name = activity.name || '';
  const title = activity.title || '';
  const desc = activity.description || '';
  if (badge.includes('每日')) return true;
  const heading = `${name} ${title}`;
  if (heading.includes('每日') && (/token/i.test(heading) || heading.includes('免费') || heading.includes('积分'))) {
    return true;
  }
  if (/scnet-max/i.test(desc) && (desc.includes('每日') || desc.includes('领取'))) {
    return true;
  }
  return false;
}

/**
 * 计算某个指定模型（默认 `SCNet-Max`）当前生效中的免费余量。
 *
 * 账号里可能同时存在其他模型的专属量包（例如双十一送的 `GLM-5.3-Flash` 1 亿），
 * 这些量包不能用于 `SCNet-Max`，因此不能拿 `credits.totalBalance` 代替单模型余量。
 *
 * @param {{ activeList?: Array<{ model?: string, balance?: number }> } | null | undefined} credits
 * @param {string} [modelId]
 * @returns {number | undefined} 无统计数据时返回 `undefined`，否则返回该模型生效余额之和
 */
export function modelFreeBalance(credits, modelId = DEFAULT_MODEL_ID) {
  if (!credits || !Array.isArray(credits.activeList)) return undefined;
  const target = String(modelId || DEFAULT_MODEL_ID).trim().toLowerCase();
  let sum = 0;
  for (const item of credits.activeList) {
    if (!appliesToModel(item, target)) continue;
    const bal = parseNonNegativeNumber(item.balance);
    if (bal !== undefined) sum += bal;
  }
  return sum;
}

/** 一条额度包是否可用于 `target`（已转小写的模型 id）：通用包对任何模型可用，其余按模型名匹配。 */
function appliesToModel(item, target) {
  return typeof item?.model === 'string'
    && (item.model === ALL_MODELS || item.model.trim().toLowerCase() === target);
}

/**
 * 计算某个指定模型（默认 `SCNet-Max`）所有「余额 > 0 的生效额度包」中最早的到期时间。
 *
 * 最早到期时间用于 Magpie 的账号用量卡片。
 *
 * @param {{ activeList?: Array<{ model?: string, balance?: number, expireTime?: string }> } | null | undefined} credits
 * @param {string} [modelId]
 * @returns {{ ms: number, expireTime: string | undefined }}
 */
export function earliestModelExpiry(credits, modelId = DEFAULT_MODEL_ID) {
  if (!credits || !Array.isArray(credits.activeList)) {
    return { ms: Infinity, expireTime: undefined };
  }
  const target = String(modelId || DEFAULT_MODEL_ID).trim().toLowerCase();
  let earliestMs = Infinity;
  let earliestRaw;
  for (const item of credits.activeList) {
    if (!appliesToModel(item, target)) continue;
    const bal = parseNonNegativeNumber(item.balance);
    if (bal === undefined || bal <= 0) continue;
    const ms = parsePlatformTimestamp(item.expireTime);
    if (ms !== undefined && ms < earliestMs) {
      earliestMs = ms;
      earliestRaw = item.expireTime;
    }
  }
  return { ms: earliestMs, expireTime: earliestRaw };
}

export const FREE_CREDIT_EMPTY_CODE = 'SCNET_FREE_CREDIT_EMPTY';

/** 判断上游是否报告额度或余额耗尽。 */
export function isQuotaFailure(failureOrError) {
  if (!failureOrError) return false;
  const code = String(failureOrError.code || failureOrError.failure?.code || '').toUpperCase();
  if (
    code === 'QUOTA' ||
    code === 'ACCOUNT_QUOTA' ||
    code === 'QUOTA_EXCEEDED' ||
    code === 'ACCOUNT_QUOTA_EXCEEDED'
  ) {
    return true;
  }
  const status = failureOrError.status ?? failureOrError.failure?.status;
  if (status === 402) return true;
  const message = String(failureOrError.message || failureOrError.failure?.message || '');
  return /insufficient[\s_-]*(?:balance|quota|credit|fund)|quota[\s_-]*exceeded|out of credit|payment required|arrears|余额不足|欠费|免费额度已用尽|额度不足|无可用额度/i.test(
    message,
  );
}

/**
 * 拉取启用中的每日免费 Token 活动列表（分页聚合，过滤无关活动）。
 *
 * @param {{ cookies: any, signal?: AbortSignal }} options
 */
export async function fetchPublishedActivities({ cookies, signal } = {}) {
  const all = [];
  const seen = new Set();
  for (let page = 1; page <= MAX_ACTIVITY_PAGES; page += 1) {
    const res = await callAcx('/operation/market/activity/published/list', {
      method: 'POST',
      cookies,
      body: {
        activityName: '',
        activityType: 'clientActivity',
        createBy: '',
        endTime: '',
        page,
        size: ACTIVITY_PAGE_SIZE,
        startTime: '',
        status: 'enable',
        timeType: 'activityTime',
      },
      signal,
    });
    if (!res.ok) return res;
    const data = res.data;
    if (!data || !Array.isArray(data.records)) {
      return { ok: false, reason: 'invalid-response', error: '活动列表数据格式异常' };
    }
    for (const raw of data.records) {
      const normalized = normalizeActivity(raw);
      if (!normalized || !isDailyTokenActivity(normalized) || seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      all.push(normalized);
    }
    const pages = Number(data.pages);
    if (!Number.isFinite(pages) || pages <= 0 || page >= pages) break;
  }
  return { ok: true, activities: all };
}

/**
 * 查询单个活动今日是否已领取。
 *
 * @param {{ cookies: any, activityId: string, signal?: AbortSignal }} options
 */
export async function fetchSingleRedeemStatus({ cookies, activityId, signal } = {}) {
  const id = cleanText(activityId);
  if (!id) return { ok: false, reason: 'invalid-request', error: '缺少活动 ID' };
  const res = await callAcx('/market/coupon/redeem-status', {
    method: 'POST',
    cookies,
    body: { activityCode: id },
    signal,
  });
  if (!res.ok) return res;
  const data = res.data;
  if (data && typeof data === 'object' && Array.isArray(data.activityStatusList)) {
    const match = data.activityStatusList.find((item) => item?.activityCode === id);
    const claimed = parseClaimedStatus(match);
    if (claimed === undefined) {
      return { ok: false, reason: 'invalid-response', error: '活动领取状态数据不完整' };
    }
    return { ok: true, claimed };
  }
  if (data && typeof data === 'object' && data.activityCode && data.activityCode !== id) {
    return { ok: false, reason: 'invalid-response', error: '活动领取状态与请求活动不匹配' };
  }
  const claimed = parseClaimedStatus(data);
  if (claimed === undefined) {
    return { ok: false, reason: 'invalid-response', error: '无法解析活动领取状态' };
  }
  return { ok: true, claimed };
}

/**
 * 批量查询多个活动的领取状态（缺失项自动退回单个查询补齐）。
 */
export async function fetchRedeemStatusBatch({ cookies, activityIds, signal } = {}) {
  const ids = [...new Set((Array.isArray(activityIds) ? activityIds : []).map(cleanText).filter(Boolean))];
  const statuses = new Map();
  const errors = new Map();
  if (ids.length === 0) return { ok: true, statuses, errors };

  if (ids.length > 1) {
    const batch = await callAcx('/market/coupon/redeem-status', {
      method: 'POST',
      cookies,
      body: { activityCodeList: ids, activityCode: ids[0] },
      signal,
    });
    if (!batch.ok) {
      if (batch.reason === 'expired' || batch.reason === 'no-session') return batch;
    } else if (batch.data && typeof batch.data === 'object' && Array.isArray(batch.data.activityStatusList)) {
      const allowed = new Set(ids);
      for (const item of batch.data.activityStatusList) {
        const code = cleanText(item?.activityCode);
        const claimed = parseClaimedStatus(item);
        if (code && allowed.has(code) && claimed !== undefined) {
          statuses.set(code, claimed);
        }
      }
    } else {
      const claimed = parseClaimedStatus(batch.data);
      if (claimed !== undefined) statuses.set(ids[0], claimed);
    }
  }

  const remaining = ids.filter((id) => !statuses.has(id));
  if (remaining.length > 0) {
    const results = await Promise.all(
      remaining.map(async (id) => ({ id, res: await fetchSingleRedeemStatus({ cookies, activityId: id, signal }) })),
    );
    for (const { id, res } of results) {
      if (res.ok) {
        statuses.set(id, res.claimed);
      } else {
        if (res.reason === 'expired' || res.reason === 'no-session') return res;
        errors.set(id, res.error || '查询领取状态失败');
      }
    }
  }

  return { ok: true, statuses, errors };
}

/**
 * 领取并兑换单个活动，随后立刻复查 `redeem-status` 确认最终到账状态。
 */
export async function claimActivityOnce({ cookies, activityId, signal } = {}) {
  const id = cleanText(activityId);
  if (!id || id.length > 128) {
    return { ok: false, outcome: 'invalid', reason: 'invalid-request', error: '无效的活动 ID' };
  }
  const claimRes = await callAcx('/market/coupon/claim-and-redeem', {
    method: 'POST',
    cookies,
    body: { activityCode: id },
    signal,
  });
  if (!claimRes.ok && (claimRes.reason === 'expired' || claimRes.reason === 'no-session')) {
    return { ok: false, outcome: 'failed', reason: claimRes.reason, error: claimRes.error };
  }

  const verify = await fetchSingleRedeemStatus({ cookies, activityId: id, signal });
  if (verify.ok && verify.claimed === true) {
    return { ok: true, outcome: 'claimed', claimed: true };
  }
  if (!claimRes.ok && claimRes.reason === 'rejected' && verify.ok && verify.claimed === false) {
    return {
      ok: false,
      outcome: 'rejected',
      reason: 'rejected',
      claimed: false,
      error: claimRes.error || '领取失败',
    };
  }
  if (!verify.ok && (verify.reason === 'expired' || verify.reason === 'no-session')) {
    return { ok: false, outcome: 'failed', reason: verify.reason, error: verify.error };
  }
  return {
    ok: false,
    outcome: 'unconfirmed',
    reason: claimRes.ok ? 'unconfirmed' : claimRes.reason,
    error: claimRes.ok
      ? '领取请求已提交，但暂未确认到账，请稍后刷新查看'
      : claimRes.error || '领取结果待确认，请稍后刷新查看',
  };
}

/**
 * 拉取额度统计的一页。
 *
 * 平台当前按分页返回 `{ records, total, pages, ... }`。原插件按 `{ list }` 解析，这里两种都认。
 * 返回值里的 `pages` 是总页数，`data` 是接口的原始返回。
 */
async function fetchStatisticsPage({ cookies, accountId, page, signal }) {
  const statRes = await callAcx('/charge/account/llmapi/resource/list/statistics', {
    method: 'POST',
    cookies,
    body: { accountId, page, size: STATISTICS_PAGE_SIZE },
    signal,
    timeoutMs: CREDITS_TIMEOUT_MS,
  });
  if (!statRes.ok) return statRes;
  const data = statRes.data;
  if (data && typeof data === 'object') {
    if (Array.isArray(data.records)) {
      return { ok: true, rows: data.records, pages: parseNonNegativeNumber(data.pages), data };
    }
    if (Array.isArray(data.list)) return { ok: true, rows: data.list, pages: 1, data };
  }
  const keys = data && typeof data === 'object' ? Object.keys(data).join(', ') || '（空）' : '（非对象）';
  return { ok: false, reason: 'invalid-response', error: `免费额度统计数据格式异常（返回字段：${keys}）` };
}

/** 接口第一页响应里的账号汇总字段（`totalBalance` 等是字符串形式的数字）；读不出来就不写。 */
function readSummary(data) {
  const summary = {};
  for (const key of ['totalBalance', 'totalPurchaseCount', 'totalUsed']) {
    const value = parseNonNegativeNumber(data?.[key]);
    if (value !== undefined) summary[key] = value;
  }
  return summary;
}

/**
 * 查询当前账号的免费 Tokens 额度统计：生效且未过期的额度包（`activeList`）、账号汇总字段，
 * 以及 `SCNet-Max` 的余额与最早到期时间。汇总字段读不到时省略。
 */
export async function fetchFreeCreditStatistics({ cookies, signal } = {}) {
  const groupRes = await callAcx('/user/customer/group/curuser-group-list?start=0&limit=9999', {
    method: 'GET',
    cookies,
    signal,
    timeoutMs: CREDITS_TIMEOUT_MS,
  });
  if (!groupRes.ok) return groupRes;
  const groups = Array.isArray(groupRes.data) ? groupRes.data : [];
  const leader = groups.find((g) => g && g.isGroupLeader === 'Leader') || groups[0];
  const accountId =
    leader?.accountId !== undefined && leader?.accountId !== null ? String(leader.accountId).trim() : '';
  if (!accountId) {
    return { ok: false, reason: 'no-account', error: '未找到可用的账号 ID' };
  }

  const rows = [];
  let summary = {};
  for (let page = 1; page <= MAX_STATISTICS_PAGES; page += 1) {
    const statRes = await fetchStatisticsPage({ cookies, accountId, page, signal });
    if (!statRes.ok) return statRes;
    rows.push(...statRes.rows);
    // 汇总字段只描述整个账号，从第一页的响应里读。
    if (page === 1) summary = readSummary(statRes.data);
    // 翻到最后一页为止；返回里没有总页数时，以「本页不满」作为结束标志。
    const lastPage = statRes.pages === undefined
      ? statRes.rows.length < STATISTICS_PAGE_SIZE
      : page >= statRes.pages;
    if (lastPage) break;
  }

  const activeList = rows.flatMap(normalizePackages);

  const scnetMaxBalance = modelFreeBalance({ activeList }, DEFAULT_MODEL_ID) ?? 0;
  const earliest = earliestModelExpiry({ activeList }, DEFAULT_MODEL_ID);

  return {
    ok: true,
    credits: {
      ...summary,
      scnetMaxBalance,
      earliestScnetMaxExpireTime: earliest.expireTime,
      earliestScnetMaxExpiryMs: Number.isFinite(earliest.ms) ? earliest.ms : undefined,
      activeList,
      totalRecords: rows.length,
    },
  };
}
