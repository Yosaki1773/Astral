import { SgRecord } from "../model/sgRecord";
import { SgRecordStatus, ApiFormat, ConfigKey, RequestActivityStage, ActivityLevel } from "../constants";
import recordManager, { type RecordUpdateData } from "../manager/recordManager";
import storageManager from "../manager/storageManager";
import ormService from "./ormService";
import objectStorageService from "./objectStorageService";
import configService from "./configService";
import requestActivityService from "./requestActivityService";

interface RecordPayload {
    request: string | null;
    response: string | null;
}

const RECORD_PAYLOAD_PREFIX = "record/";

function isLogEnabled(): boolean {
    return process.env.RECORD_LOG_ENABLED === "true";
}

async function isPayloadRecordingEnabled(): Promise<boolean> {
    return (await configService.getConfig(ConfigKey.RECORD_PAYLOAD_ENABLED)).getBoolean();
}

function storageKey(recordId: number): string {
    return `${RECORD_PAYLOAD_PREFIX}${recordId}`;
}

async function readPayload(recordId: number): Promise<RecordPayload> {
    const raw = await objectStorageService.getText(storageKey(recordId));
    if (!raw) {
        return { request: null, response: null };
    }
    try {
        const parsed = JSON.parse(raw) as Partial<RecordPayload>;
        return {
            request: parsed.request ?? null,
            response: parsed.response ?? null,
        };
    } catch (e) {
        console.error(`[RecordService] Failed to parse stored payload for record ${recordId}:`, e);
        return { request: null, response: null };
    }
}

async function writePayload(recordId: number, payload: RecordPayload): Promise<void> {
    await objectStorageService.putText(storageKey(recordId), JSON.stringify(payload));
}

async function attachPayload(record: SgRecord): Promise<SgRecord> {
    const payload = await readPayload(Number(record.id));
    record.request_data = payload.request;
    record.response_data = payload.response;
    return record;
}

/** 按租户清空 payload：先查该租户 record id 列表再逐个删 key（recordId 全局唯一，天然无跨租户冲突） */
async function clearPayloads(tenantId?: number): Promise<number> {
    if (tenantId === undefined) {
        return objectStorageService.deleteByPrefix(RECORD_PAYLOAD_PREFIX);
    }
    const ids = await recordManager.listIdsByTenant(tenantId);
    let cleared = 0;
    for (const id of ids) {
        await objectStorageService.delete(storageKey(id));
        cleared += 1;
    }
    return cleared;
}

const RECORD_ID_FROM_KEY = /^record\/(\d+)$/;
const JSON_ESCAPABLE_CHARS = /["\\/\b\f\n\r\t]/;
const SCAN_YIELD_INTERVAL_MS = 12;


interface KeywordMatcher {
    needle: string;
    hasJsonEscapableChar: boolean;
    unicodeEscapes: string[];
}


function buildKeywordMatcher(needle: string): KeywordMatcher {
    const escapeSet = new Set<string>();
    for (const ch of needle) {
        for (const variant of [ch, ch.toUpperCase()]) {
            for (let i = 0; i < variant.length; i++) {
                escapeSet.add(`\\u${variant.charCodeAt(i).toString(16).padStart(4, "0")}`);
            }
        }
    }
    return {
        needle,
        hasJsonEscapableChar: JSON_ESCAPABLE_CHARS.test(needle),
        unicodeEscapes: [...escapeSet],
    };
}


function yieldToEventLoop(): Promise<void> {
    if (typeof setImmediate === "function") {
        return new Promise(resolve => setImmediate(resolve));
    }
    return new Promise(resolve => setTimeout(resolve, 0));
}


function parseStoredPayload(recordId: number, raw: string | null): RecordPayload {
    if (!raw) {
        return { request: null, response: null };
    }
    try {
        const parsed = JSON.parse(raw) as Partial<RecordPayload>;
        return {
            request: parsed.request ?? null,
            response: parsed.response ?? null,
        };
    } catch (e) {
        console.error(`[RecordService] Failed to parse stored payload for record ${recordId}:`, e);
        return { request: null, response: null };
    }
}


function payloadContainsKeyword(payload: string | null, matcher: KeywordMatcher): boolean {
    if (!payload) {
        return false;
    }
    const lowerPayload = payload.toLowerCase();
    if (lowerPayload.includes(matcher.needle)) {
        return true;
    }

    // 只有原文中出现反斜杠转义时，JSON.parse 解码后的字符串才可能产生原文未命中的新子串。
    if (!lowerPayload.includes("\\")) {
        return false;
    }
    const mayMatchViaUnicode = lowerPayload.includes("\\u")
        && matcher.unicodeEscapes.some(esc => lowerPayload.includes(esc));
    if (!matcher.hasJsonEscapableChar && !mayMatchViaUnicode) {
        return false;
    }

    // 详情展示会解析 JSON；同时搜索解码后的字符串，避免中文转义、引号、换行等漏检。
    let parsed: unknown;
    try {
        parsed = JSON.parse(payload);
    } catch {
        // 失败响应可能是纯文本，已在上面的原文匹配中处理。
        return false;
    }

    function containsText(value: unknown): boolean {
        if (typeof value === "string") {
            return value.toLowerCase().includes(matcher.needle);
        }
        if (value !== null && typeof value === "object") {
            return Object.values(value).some(containsText);
        }
        return false;
    }

    return containsText(parsed);
}


interface FindMatchingRecordIdsOptions {
    candidateIds?: number[];
    signal?: AbortSignal;
}


/**
 * 按关键字扫描对象存储中 record 载荷，返回请求或响应字段中含子串的 record id 集合。
 * 大小写不敏感；只在 keyword 非空时调用。
 *
 * 传入 candidateIds 时仅扫描满足前置条件（租户/模型/用户/状态/时间）的候选记录；
 * 扫描过程定期让出事件循环并监听 signal 中止，避免长扫描阻塞 Node 主线程。
 */
async function findMatchingRecordIds(
    keyword: string,
    options?: FindMatchingRecordIdsOptions,
): Promise<number[]> {
    const needle = keyword.toLowerCase();
    if (!needle) {
        return [];
    }

    const signal = options?.signal;
    if (signal?.aborted) {
        return [];
    }

    let targetIds: number[];
    if (options?.candidateIds !== undefined) {
        targetIds = options.candidateIds;
        if (targetIds.length === 0) {
            return [];
        }
    } else {
        const keys = await objectStorageService.listKeysByPrefix(RECORD_PAYLOAD_PREFIX);
        targetIds = [];
        for (const key of keys) {
            const match = RECORD_ID_FROM_KEY.exec(key);
            if (!match) {
                continue;
            }
            const recordId = parseInt(match[1], 10);
            if (!Number.isNaN(recordId)) {
                targetIds.push(recordId);
            }
        }
    }

    const matcher = buildKeywordMatcher(needle);
    const readText = await objectStorageService.createTextReader();
    const matched: number[] = [];
    let lastYieldAt = Date.now();

    for (const recordId of targetIds) {
        if (signal?.aborted) {
            break;
        }

        const raw = await readText(storageKey(recordId));
        if (raw) {
            const payload = parseStoredPayload(recordId, raw);
            if (payloadContainsKeyword(payload.request, matcher) || payloadContainsKeyword(payload.response, matcher)) {
                matched.push(recordId);
            }
        }

        const now = Date.now();
        if (now - lastYieldAt >= SCAN_YIELD_INTERVAL_MS) {
            await yieldToEventLoop();
            lastYieldAt = Date.now();
        }
    }

    return matched;
}

// 一条用户请求 = 一条 record：进入路由循环前创建，此时还不知道命中的上游
// 上游信息（vendor_id / vendor_model_name / upstream_format）由后续每次上游尝试 update 覆盖
async function create(
    userId: number,
    modelId: number | null,
    requestData: string | null,
    clientFormat: string | null = null,
    tenantId?: number,
) {
    if (isLogEnabled()) {
        console.log(`[RecordService] Creating record: user=${userId}, model=${modelId}`);
        if (requestData) {
            console.log(`[RecordService] Request data: ${requestData}`);
        }
    }

    const record = await recordManager.create({
        user_id: userId,
        model_id: modelId,
        vendor_id: null,
        vendor_model_name: null,
        status: SgRecordStatus.INIT,
        client_format: clientFormat,
        upstream_format: null,
        first_token_latency: null,
        start_at: new Date(),
        end_at: null,
        cost: 0,
        tenant_id: tenantId ?? null,
    });

    if (await isPayloadRecordingEnabled()) {
        await writePayload(Number(record.id), {
            request: requestData ?? null,
            response: null,
        });
    }

    return record;
}

async function updateResponsePayload(recordId: number, responseData: string | null): Promise<void> {
    if (await isPayloadRecordingEnabled()) {
        const payload = await readPayload(recordId);
        payload.response = responseData;
        await writePayload(recordId, payload);
    }
}


async function update(recordId: number, data: RecordUpdateData) {
    if (isLogEnabled()) {
        console.log(`[RecordService] Updating record ${recordId}:`, JSON.stringify(data, null, 2));
    }

    // response_data 存在对象存储，写入表前先落存储
    if (Object.prototype.hasOwnProperty.call(data, "response_data")) {
        await updateResponsePayload(recordId, (data as any).response_data ?? null);
    }

    return recordManager.update(recordId, data);
}

async function latest(limit: number = 10, summaryOnly: boolean = false, tenantId?: number) {
    const records = await recordManager.latest(limit, summaryOnly, tenantId);

    if (!summaryOnly) {
        await Promise.all(records.map((r: SgRecord) => attachPayload(r)));
    }
    return records;
}

export interface MarkFailedOptions {
    /** 活动文案；省略时默认用 failed_code 本身（中文标签由前端 FAILED_CODE_LABELS 映射） */
    message?: string;
    /** 活动 stage，默认 result */
    stage?: RequestActivityStage;
    /** 活动级别，默认 warn */
    level?: ActivityLevel;
    /** 追加到活动 detail 的额外字段 */
    detail?: Record<string, unknown>;
    /** 同时写入 response_data（存在对象存储） */
    response_data?: string | null;
}

/**
 * 统一「把 record 标为失败」的收尾：更新 FAILED + failed_code + end_at，并追加一条 RESULT 活动。
 * 供各失败路径（上游超时/断连、非成功响应等）复用，避免 update + append 两步重复。
 * options 传 null 表示无附加参数；message 省略时默认用 failed_code 本身作为活动文案。
 */
async function markFailed(
    recordId: number,
    failedCode: string | null,
    options: MarkFailedOptions | null = null,
): Promise<void> {
    const opts = options ?? {};

    const updateData: RecordUpdateData = {
        status: SgRecordStatus.FAILED,
        failed_code: failedCode,
        end_at: new Date(),
    };
    if (opts.response_data !== undefined) {
        updateData.response_data = opts.response_data;
    }
    await update(recordId, updateData);

    const label = opts.message ?? failedCode ?? "请求失败";

    await requestActivityService.append(
        recordId,
        opts.stage ?? RequestActivityStage.RESULT,
        label,
        {
            status: SgRecordStatus.FAILED,
            ...(failedCode !== null ? { failed_code: failedCode } : {}),
            ...opts.detail,
        },
        opts.level ?? ActivityLevel.ERROR,
    );
}

/**
 * 仅在 record 仍处于活跃状态（INIT/PROCESSING）时标记为失败，并追加 RESULT 活动。
 * 若记录已处于 SUCCESS/FAILED 等终态，则跳过且不写活动日志，避免覆盖正常结果。
 * 返回布尔值表示是否实际执行了状态流转。
 */
async function markFailedIfActive(
    recordId: number,
    failedCode: string | null,
    options: MarkFailedOptions | null = null,
): Promise<boolean> {
    const opts = options ?? {};

    const updateData: RecordUpdateData = {
        status: SgRecordStatus.FAILED,
        failed_code: failedCode,
        end_at: new Date(),
    };
    if (opts.response_data !== undefined) {
        if (await isPayloadRecordingEnabled()) {
            const payload = await readPayload(recordId);
            payload.response = opts.response_data ?? null;
            await writePayload(recordId, payload);
        }
    }

    const affected = await recordManager.updateIfActive(recordId, updateData);
    if (affected <= 0) {
        return false;
    }

    const label = opts.message ?? failedCode ?? "请求失败";
    await requestActivityService.append(
        recordId,
        opts.stage ?? RequestActivityStage.RESULT,
        label,
        {
            status: SgRecordStatus.FAILED,
            ...(failedCode !== null ? { failed_code: failedCode } : {}),
            ...opts.detail,
        },
        opts.level ?? ActivityLevel.ERROR,
    );

    return true;
}

/**
 * 记一条失败记录（创建 + 标记 FAILED + 追加 RESULT 活动）。
 * 与 markFailed 一致会写活动日志，保证失败时间线可追溯（如阶段一规则拒绝 403/429）。
 * message 省略时默认用 failedCode 本身作为活动文案。
 */
async function recordFailedRequest(
    userId: number,
    modelName: string | null,
    body: string,
    clientFormat: ApiFormat,
    failedCode: string,
    modelId: number | null = null,
    message?: string,
    detail?: Record<string, unknown>,
    tenantId?: number,
) {
    try {
        const record = await create(
            userId,
            modelId,
            body,
            clientFormat,
            tenantId,
        );
        await markFailed(record.id, failedCode, {
            message: message ?? failedCode,
            ...(detail ? { detail } : {}),
        });
    } catch (e) {
        console.error("Failed to write failed record:", e);
    }
}

/** 当前已保存的请求/响应内容大小；Worker 的 R2 数据不纳入本地统计。 */
async function getPayloadStorageSize(): Promise<number | null> {
    if (!ormService.isNode) {
        return null;
    }
    return storageManager.sumSizeByPrefix(RECORD_PAYLOAD_PREFIX);
}


export default {
    getPayloadStorageSize,
    create,
    update,
    updateResponsePayload,
    latest,
    markFailed,
    markFailedIfActive,
    recordFailedRequest,
    attachPayload,
    clearPayloads,
    findMatchingRecordIds,
};
