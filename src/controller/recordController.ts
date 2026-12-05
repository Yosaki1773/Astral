import { Context } from "hono";
import { SgRecord } from "../model/sgRecord";
import recordManager from "../manager/recordManager";
import recordService from "../service/recordService";
import configService from "../service/configService";
import { ConfigKey, RequestActivityStage } from "../constants";
import { parsePaginationQuery } from "../util/paginationUtil";
import timestampUtil from "../util/timestampUtil";
import gatewayRetryService, { RETRY_COMMANDS, type RetryCommand } from "../service/gatewayRetryService";
import customError from "../customError";
import requestActivityService from "../service/requestActivityService";

function serializeRecord(record: SgRecord) {
    const data = record.toData() as Record<string, unknown>;
    const rawAttributes = (record as any).getAttributes?.() as Record<string, unknown> | undefined;

    return {
        ...data,
        start_at: timestampUtil.toIsoTimestamp(rawAttributes?.start_at ?? data.start_at),
        end_at: timestampUtil.toIsoTimestamp(rawAttributes?.end_at ?? data.end_at),
    };
}

async function listRecords(c: Context) {
    const scope = c.get("tenantScope")!;
    const query = c.req.query();
    const { pageSize, offset } = parsePaginationQuery(query);
    const { status, start_time, end_time, keyword } = query;

    // user_ids 和 model_ids 支持多选，格式为逗号分隔的 ID 列表
    const userIds = query.user_ids ? query.user_ids.split(",").map(Number).filter(Boolean) : null;
    const modelIds = query.model_ids ? query.model_ids.split(",").map(Number).filter(Boolean) : null;

    // 关键字搜索：trim 后非空才扫描对象存储；先用其余筛选条件收缩候选集并监听客户端断开中止
    const trimmedKeyword = typeof keyword === "string" ? keyword.trim() : "";
    let recordIds: number[] | null = null;
    if (trimmedKeyword) {
        const candidateIds = await recordManager.listCandidateIds({
            status,
            startTime: start_time,
            endTime: end_time,
            userIds,
            modelIds,
        }, scope.tenantId);
        const signal = c.req.raw?.signal;
        recordIds = await recordService.findMatchingRecordIds(trimmedKeyword, {
            candidateIds,
            signal,
        });
        if (signal?.aborted) {
            return new Response(null, { status: 499 });
        }
    }

    const { list: records, total } = await recordManager.list({
        status,
        startTime: start_time,
        endTime: end_time,
        userIds,
        modelIds,
        recordIds,
        pageSize,
        offset,
        summaryOnly: true,
    }, scope.tenantId);

    return c.json({
        list: records.map(record => ({
            ...serializeRecord(record),
            retry_control: gatewayRetryService.get(Number(record.id), scope.tenantId)?.snapshot() ?? null,
        })),
        total,
    });
}

async function latestRecords(c: Context) {
    const scope = c.get("tenantScope")!;
    const query = c.req.query();
    const { pageSize } = parsePaginationQuery(query, 10);
    const records = await recordService.latest(pageSize, false, scope.tenantId);
    return c.json(records.map(serializeRecord));
}

async function getRecord(c: Context) {
    const scope = c.get("tenantScope")!;
    const id = c.req.param("id");
    const recordId = parseInt(id, 10);
    console.log("id", id, "recordId", recordId);

    if (isNaN(recordId)) {
        return c.json({ error: "Invalid ID format" }, 400);
    }

    const record = await recordManager.findByIdInTenant(recordId, scope.tenantId);

    if (!record) {
        return c.json({ error: "Record not found" }, 404);
    }

    await recordService.attachPayload(record);

    return c.json(serializeRecord(record));
}

async function resolveControlRecord(c: Context) {
    const scope = c.get("tenantScope")!;
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || id <= 0) throw new customError.AppError("Invalid ID", 400);
    const record = await recordManager.findByIdInTenant(id, scope.tenantId);
    if (!record) throw new customError.NotFoundError("Record not found");
    return { record, id, session: gatewayRetryService.get(id, scope.tenantId) };
}

async function getRetry(c: Context) {
    const { record, session } = await resolveControlRecord(c);
    return c.json({ status: record.status, control: session?.snapshot() ?? null });
}

async function controlRetry(c: Context) {
    const { id, session } = await resolveControlRecord(c);
    const body = await c.req.json().catch(() => null) as { action?: RetryCommand } | null;
    if (!body?.action || !RETRY_COMMANDS.includes(body.action)) throw new customError.AppError("Invalid retry action", 400);
    if (!session?.command(body.action)) throw new customError.AppError("Request is no longer controllable for this action", 409);
    await requestActivityService.append(id, RequestActivityStage.UPSTREAM_ATTEMPT, "管理员操作在途请求", {
        action: body.action, operator_id: c.get("user")?.id,
    });
    return c.json({ control: session.snapshot() });
}

async function deleteRecord(c: Context) {
    const scope = c.get("tenantScope")!;
    const id = parseInt(c.req.param("id"), 10);
    if (isNaN(id)) {
        return c.json({ error: "Invalid ID" }, 400);
    }

    if (gatewayRetryService.get(id, scope.tenantId)) {
        return c.json({ error: "Cannot delete an active request" }, 409);
    }
    const deleted = await recordManager.deleteById(id, scope.tenantId);
    if (!deleted) {
        return c.json({ error: "Record not found" }, 404);
    }

    return c.json({ success: true });
}

async function clearPayload(c: Context) {
    const scope = c.get("tenantScope")!;
    const cleared = await recordService.clearPayloads(scope.tenantId);
    return c.json({ success: true, cleared });
}

async function clearAll(c: Context) {
    const scope = c.get("tenantScope")!;
    const count = await recordManager.deleteAll(scope.tenantId);
    return c.json({ success: true, deleted: count });
}

async function recoverOrphans(c: Context) {
    const scope = c.get("tenantScope")!;
    const thresholdMs = await configService.getNumber(ConfigKey.ORPHAN_RECOVER_THRESHOLD_MS);
    // getNumber() 对未配置/非法值返回 0，回退默认阈值 10 分钟
    const recovered = await recordManager.recoverOrphans(thresholdMs > 0 ? thresholdMs : 600000, scope.tenantId);
    return c.json({ success: true, recovered });
}

export default {
    listRecords,
    latestRecords,
    getRecord,
    deleteRecord,
    clearPayload,
    clearAll,
    recoverOrphans,
    getRetry,
    controlRetry,
};
