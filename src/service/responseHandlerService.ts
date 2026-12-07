import { Buffer } from "node:buffer";
import { Context } from "hono";
import { streamSSE, SSEStreamingApi } from "hono/streaming";
import { StatusCode } from "hono/utils/http-status";
import type { WriteStream } from "fs";
import type { ProtocolStreamEvent } from "../util/protocolConverter/protocolTypes";
import { SgModel } from "../model/sgModel";
import { SgUser } from "../model/sgUser";
import { SgRecord } from "../model/sgRecord";
import { ApiFormat, FailedCode, SgRecordStatus, RequestActivityStage, ActivityLevel, ConfigKey } from "../constants";
import { BaseConverter } from "../util/protocolConverter/BaseConverter";
import { AccumulatorBase } from "../util/accumulator/accumulatorBase";
import recordService, { type MarkFailedOptions } from "./recordService";
import requestActivityService from "./requestActivityService";
import configService from "./configService";
import abortTimeoutUtil from "../util/abortTimeoutUtil";
import userService from "./userService";
import streamLogService from "./streamLogService";
import usageUtils, { type Dict } from "../util/protocol/usageUtil";
import upstreamFailureUtil from "../util/protocol/upstreamFailureUtil";
import openaiChatAccumulator from "../util/accumulator/openaiChatAccumulator";
import anthropicAccumulator from "../util/accumulator/anthropicAccumulator";
import responsesAccumulator from "../util/accumulator/responsesAccumulator";
import sseEventUtil from "../util/protocol/sseEventUtil";
import runInBackgroundUtil from "../util/runInBackgroundUtil";
import customError from "../customError";


// ====================================================================
// 内部类型
// ====================================================================

interface StreamRunResult {
    accumulator: AccumulatorBase;
    failedCode: string | null;
    errorMessage: string | null;
}


type StreamFrame = ProtocolStreamEvent & { comment?: string };

interface StreamPrelude {
    reader: ReadableStreamDefaultReader<Uint8Array>;
    decoder: TextDecoder;
    accumulator: AccumulatorBase;
    frames: StreamFrame[];
    buffer: string;
    raw: string;
    ended: boolean;
    pending?: Promise<ReadableStreamReadResult<Uint8Array>>;
    errorCode: string | null;
    detach: () => void;
    discard: () => void;
}

interface RunSSELoopOptions {
    recordId: number;
    accumulator: AccumulatorBase;
    converter: BaseConverter | null;
    prelude?: StreamPrelude;
}

// 流式读循环日志前缀（runSSELoop 只被 handleStreamResponse 一处调用，直接固化）
const SSE_LOOP_LOG_PREFIX = "[responseHandlerService]";


// ====================================================================
// 内部方法
// ====================================================================

/**
 * 向客户端写入一个事件块：
 * - 心跳注释块（comment 有值）→ stream.write 原样透传（writeSSE 只能输出 data: 行，注释需原样写）
 * - 数据事件 → writeSSE 输出 data:/event:/id:
 * 任一路写失败都视为客户端断开，统一包成 ClientWriteError 由外层 catch 按类型归类。
 */
async function writeEventToClient(
    stream: SSEStreamingApi,
    event: ProtocolStreamEvent & { comment?: string },
): Promise<void> {
    try {
        if (event.comment) {
            await stream.write(event.comment + "\n\n");
        } else {
            await stream.writeSSE({
                data: event.data,
                event: event.event,
                id: event.id,
            });
        }
    } catch (e: any) {
        throw new customError.ClientWriteError(e);
    }
}


/**
 * 消费上游 SSE 流：decode → 拆分事件 → 协议转换 → 累加 → 实时转发给客户端。
 * 返回统一状态供收尾使用（finalizeStreamResult）。
 */
async function runSSELoop(
    c: Context,
    upstreamRes: Response,
    stream: SSEStreamingApi,
    logStream: WriteStream | null,
    opts: RunSSELoopOptions,
): Promise<StreamRunResult> {
    const { accumulator, prelude } = opts;
    const upstreamReader = prelude?.reader ?? upstreamRes.body!.getReader();
    const decoder = prelude?.decoder ?? new TextDecoder();
    let buffer = prelude?.buffer ?? "";
    let failedCode: string | null = null;
    let errorMessage: string | null = null;
    const markFailure = (code: FailedCode, message: string | null): void => {
        if (failedCode !== null) return;
        failedCode = code;
        errorMessage = message;
    };

    // 相邻 chunk 空闲超时：超时置 UPSTREAM_TIMEOUT 并取消上游 body
    const idleTimeoutMs = await configService.getNumber(ConfigKey.UPSTREAM_STREAM_IDLE_TIMEOUT_MS);
    const maxBufferBytes = await configService.getNumber(ConfigKey.SSE_MAX_BUFFER_BYTES);

    // 客户端断开感知：直接订阅客户端信号，已断开则立即触发
    const unsubscribeClientAbort = abortTimeoutUtil.onSignalAbort(c.req.raw.signal, () => {
        markFailure(FailedCode.CLIENT_DISCONNECTED, "客户端断开连接，网关已中止上游请求");
        upstreamReader.cancel().catch(() => {});
    });

    // 每秒最多发布一次已生成回复，不逐 token 写库；写入不阻塞客户端转发。
    let previewDirty = false;
    let previewWrite: Promise<void> | null = null;
    const previewTimer = setInterval(() => {
        if (!previewDirty || previewWrite || accumulator.isCompleted() || accumulator.isErrored()) return;
        previewDirty = false;
        previewWrite = recordService.updateResponsePayload(opts.recordId, JSON.stringify(accumulator.getResponse()))
            .catch(error => console.error("[responseHandlerService] Failed to save reply preview:", error))
            .finally(() => { previewWrite = null; });
    }, 1000);

    // 投递一组客户端事件：先喂旁路累加器（只记录流状态供收尾判定成败，不决定是否转发 ——
    // 上游的错误事件因此会照常下发，客户端能看到错误详情，而不是只等到一条被截断的流，
    // HTTP 已是 200，SSE 体是唯一的错误通道），再写 SSE。主循环与 EOF 收尾共用。
    async function deliverClientEvents(clientEvents: ProtocolStreamEvent[]): Promise<void> {
        for (const clientEvent of clientEvents) {
            if (!clientEvent.data) continue;

            accumulator.addEvent(clientEvent);
            previewDirty = true;
            if (accumulator.isErrored()) {
                markFailure(accumulator.isParseFailed() ? FailedCode.SSE_PARSE_ERROR : FailedCode.UPSTREAM_ERROR, null);
            }

            await writeEventToClient(stream, clientEvent);
        }
    }

    async function consumeText(chunk: string, atEnd = false): Promise<void> {
        if (chunk) streamLogService.appendStreamLog(logStream, chunk);
        const split = sseEventUtil.splitEvents(buffer + chunk, atEnd);
        buffer = split.remainingBuffer;
        for (const event of split.events) {
            if (event.comment) {
                await writeEventToClient(stream, event);
                continue;
            }
            await deliverClientEvents(opts.converter
                ? opts.converter.convertStreamEvent(event.data, event.event, event.id)
                : [event]);
        }
        if (maxBufferBytes > 0 && buffer.length * 3 > maxBufferBytes && Buffer.byteLength(buffer) > maxBufferBytes) {
            markFailure(FailedCode.SSE_PARSE_ERROR, `上游 SSE 未完成帧超过缓冲上限（${maxBufferBytes} 字节）`);
        }
    }

    try {
        if (prelude) {
            if (prelude.raw) streamLogService.appendStreamLog(logStream, prelude.raw);
            for (const frame of prelude.frames) await writeEventToClient(stream, frame);
            previewDirty = prelude.frames.length > 0;
            if (accumulator.isErrored()) {
                markFailure(accumulator.isParseFailed() ? FailedCode.SSE_PARSE_ERROR : FailedCode.UPSTREAM_ERROR, null);
            }
        }
        let pending = prelude?.pending;
        let ended = prelude?.ended;
        while (failedCode === null && !accumulator.isCompleted()) {
            const result = ended ? { done: true as const, value: undefined }
                : await (pending ?? abortTimeoutUtil.readChunk(upstreamReader, idleTimeoutMs));
            pending = undefined;
            ended = false;
            if (result.done) {
                if (failedCode !== null) break;
                await consumeText(decoder.decode(), true);
                // 非空残帧不是正常 EOF，不替它合成终止事件。
                if (buffer.trim()) markFailure(FailedCode.SSE_PARSE_ERROR, null);
                if (failedCode !== null) break;
                const tailEvents = opts.converter ? opts.converter.onUpstreamEnd() : [];
                await deliverClientEvents(tailEvents);
                accumulator.onUpstreamEnd();
                break;
            }

            await consumeText(decoder.decode(result.value, { stream: true }));

            // 逻辑上已经结束——正常收尾（收到终止标记）或已出错——就不必再等上游关连接了，
            // 立即收尾。否则上游发完终止标记后挂着不断开时，客户端要等空闲超时（默认 180s）
            // 才能拿到流结束，收尾落库（含成功计费）也被拖到那时。
            if (accumulator.isCompleted() || failedCode !== null) {
                upstreamReader.cancel().catch(() => {});
                break;
            }
        }
    } catch (e) {
        console.error(`${SSE_LOOP_LOG_PREFIX} Stream error:`, e);
        if (abortTimeoutUtil.isTaggedError(e)) {
            markFailure(e.failedCode, e.message);
        } else {
            markFailure(e instanceof customError.ClientWriteError ? FailedCode.CLIENT_DISCONNECTED : FailedCode.UNKNOWN, abortTimeoutUtil.describeError(e));
        }
    }

    clearInterval(previewTimer);
    // 等待已启动的快照写入，防止它在最终落库后回写旧的部分回复。
    if (previewWrite) await previewWrite;
    unsubscribeClientAbort();
    if (prelude) void upstreamReader.cancel().catch(() => {});
    return { accumulator, failedCode, errorMessage };
}


/**
 * 流式收尾（后台执行）：完成 → 记成功 + 扣费；中断 / 上游错误 / 流不完整 → 记 FAILED。
 * 成功分支统一按 OpenAI 口径解析 accumulator 输出的规范化 usage（三个 accumulator 已统一键）。
 */
function finalizeStreamResult(
    c: Context,
    record: SgRecord,
    model: SgModel,
    user: SgUser,
    state: StreamRunResult,
    onFinalized?: () => Promise<void>,
): void {
    const { accumulator, errorMessage } = state;
    let { failedCode } = state;

    runInBackgroundUtil.runInBackground(c, async () => {
        try {
            await persist();
        } finally {
            await onFinalized?.();
        }
    });

    async function persist(): Promise<void> {
        // 已完整接收即视为成功：即使随后连接断开，也可能只是客户端拿到完整结果后提前关闭
        // （客户端断开 / 上游超时不置 errored，不该覆盖成功）；标志语义见 AccumulatorBase
        if (accumulator.isCompleted()) {
            const fullResponse = accumulator.getResponse();
            const normalizedUsage = usageUtils.normalizeUsage(ApiFormat.OPENAI, accumulator.getUsage() as Dict | null);
            const usageJson = usageUtils.serializeStoredUsage(normalizedUsage?.recordUsage ?? null);
            const cost = normalizedUsage
                ? usageUtils.calculateCost(model, normalizedUsage.promptTokens, normalizedUsage.outputTokens, normalizedUsage.cacheReadTokens)
                : 0;
            const firstTokenTime = accumulator.getFirstTokenTime();

            await recordService.update(record.id, {
                response_data: JSON.stringify(fullResponse),
                status: SgRecordStatus.SUCCESS,
                usage: usageJson,
                first_token_latency: firstTokenTime !== null
                    ? firstTokenTime - record.created_at.getTime()
                    : null,
                end_at: new Date(),
                cost,
            });
            await requestActivityService.append(record.id, RequestActivityStage.RESULT, "请求成功", {
                status: SgRecordStatus.SUCCESS,
                cost,
            });

            if (user.type !== "root") {
                await userService.deductBalance(user.id, cost);
            }
            return;
        }

        // 失败收尾：先归一化失败码，再按条件补收尾参数，最后统一写入。
        // ① 未记录失败码（流结束但归因不到具体原因）→ 兜底未知错误
        if (failedCode === null) {
            failedCode = FailedCode.UNKNOWN;
        }

        // ② 上游返回错误 → 附带 error body（默认 null；仅当错误码与累加器判定一致时填充）
        let failedOptions: MarkFailedOptions | null = null;
        if (errorMessage !== null) {
            failedOptions = { response_data: errorMessage };
        } else if (failedCode === FailedCode.UPSTREAM_ERROR && accumulator.isErrored()) {
            const errorData = accumulator.getError();
            failedOptions = {
                response_data: errorData === null ? null : JSON.stringify(errorData),
            };
        }

        // ③ 统一收尾（null 表示无附加参数，交由 markFailed 默认处理）
        await recordService.markFailed(record.id, failedCode, failedOptions);
    }
}


// ====================================================================
// 公开入口
// ====================================================================

/** 非流式正文读取与失败收尾；sender 预读签名错误时也复用同一超时和断开保护。 */
async function readNonStreamResponseText(c: Context, upstreamRes: Response, record: SgRecord): Promise<string> {
    const nonStreamTimeoutMs = await configService.getNumber(ConfigKey.UPSTREAM_NON_STREAM_TIMEOUT_MS);
    try {
        return await abortTimeoutUtil.readTextWithTimeoutAndAbort(upstreamRes, nonStreamTimeoutMs, c.req.raw.signal);
    } catch (e) {
        const failedCode = abortTimeoutUtil.isTaggedError(e)
            ? e.failedCode
            : FailedCode.UPSTREAM_DISCONNECTED;
        await recordService.markFailed(record.id, failedCode, { response_data: abortTimeoutUtil.describeError(e) });
        throw e;
    }
}


/**
 * 非流式响应：各协议通用。协议转换按 converter 是否存在判断，上游 usage 按 upstreamFormat 解析。
 */
export async function handleNonStreamResponse(
    c: Context,
    upstreamRes: Response,
    record: SgRecord,
    model: SgModel,
    user: SgUser,
    upstreamFormat: ApiFormat,
    converter: BaseConverter | null = null,
    preReadText?: string,
): Promise<Response> {
    const statusCode = upstreamRes.status as StatusCode;
    if (statusCode === 204 || statusCode === 205 || statusCode === 304) {
        const endedAt = Date.now();
        const status = upstreamRes.ok ? SgRecordStatus.SUCCESS : SgRecordStatus.FAILED;
        await recordService.update(record.id, {
            response_data: null, status, usage: null, cost: 0,
            ...(upstreamRes.ok ? {} : { failed_code: FailedCode.UPSTREAM_ERROR }),
            end_at: new Date(endedAt), first_token_latency: endedAt - record.created_at.getTime(),
        });
        await requestActivityService.append(record.id, RequestActivityStage.RESULT,
            upstreamRes.ok ? "上游返回无正文成功响应" : "上游返回无正文非成功响应",
            { status, upstream_status: statusCode }, upstreamRes.ok ? ActivityLevel.INFO : ActivityLevel.ERROR);
        const response = c.body(null, statusCode);
        response.headers.delete("Content-Type");
        return response;
    }

    // 空正文也是已读值，不能再次消费原 Response。
    const responseText = preReadText !== undefined ? preReadText : await readNonStreamResponseText(c, upstreamRes, record);

    if (!upstreamRes.ok) {
        console.error("[responseHandlerService] Upstream non-stream error response:", {
            recordId: record.id,
            status: statusCode,
            contentType: upstreamRes.headers.get("content-type"),
            body: responseText,
        });

        // 非流式：首 token 时间 = 整体响应耗时
        await recordService.update(record.id, {
            response_data: responseText,
            status: SgRecordStatus.FAILED,
            usage: null,
            end_at: new Date(),
            cost: 0,
            first_token_latency: Date.now() - record.created_at.getTime(),
        });
        await requestActivityService.append(record.id, RequestActivityStage.RESULT, "上游返回非成功响应", {
            status: SgRecordStatus.FAILED,
            upstream_status: statusCode,
            response_body: responseText,
        }, ActivityLevel.ERROR);

        c.status(statusCode);
        c.res.headers.set("Content-Type", upstreamRes.headers.get("content-type") || "application/json");
        return c.body(responseText);
    }

    // 上游也可能把失败放进 HTTP 200 的响应体里（按协议各自的失败形态判定，见 upstreamFailureUtil）。
    // 只看状态码会把这类失败记成成功：status 记 success、failed_code 空着、活动日志记"请求成功"。
    const bodyFailure = upstreamFailureUtil.detectUpstreamBodyFailure(upstreamFormat, responseText);
    if (bodyFailure !== null) {
        console.error("[responseHandlerService] Upstream failure inside a 200 response body:", {
            recordId: record.id,
            upstreamErrorCode: bodyFailure.code,
            body: responseText,
        });

        await recordService.update(record.id, {
            response_data: responseText,
            status: SgRecordStatus.FAILED,
            failed_code: FailedCode.UPSTREAM_ERROR,
            usage: null,
            end_at: new Date(),
            cost: 0,
            first_token_latency: Date.now() - record.created_at.getTime(),
        });
        await requestActivityService.append(record.id, RequestActivityStage.RESULT, "上游在响应体中返回失败", {
            status: SgRecordStatus.FAILED,
            upstream_status: statusCode,
            upstream_error_code: bodyFailure.code,
            response_body: responseText,
        }, ActivityLevel.ERROR);

        // 响应仍按上游原样透传（HTTP 200 + 失败体），不擅自改成 5xx，保持上游协议语义
        c.status(statusCode);
        c.res.headers.set("Content-Type", upstreamRes.headers.get("content-type") || "application/json");
        return c.body(responseText);
    }

    let responseJson: Dict | null = null;
    try {
        const parsed: unknown = JSON.parse(responseText);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) responseJson = parsed as Dict;
    } catch {
        // 上游 HTML、空正文或截断的 JSON 不能记为成功。
    }
    if (!responseJson) {
        const endedAt = Date.now();
        await recordService.update(record.id, {
            response_data: responseText,
            status: SgRecordStatus.FAILED,
            failed_code: FailedCode.UPSTREAM_ERROR,
            usage: null,
            cost: 0,
            end_at: new Date(endedAt),
            first_token_latency: endedAt - record.created_at.getTime(),
        });
        await requestActivityService.append(record.id, RequestActivityStage.RESULT, "上游返回非 JSON 响应", {
            upstream_status: statusCode,
            content_type: upstreamRes.headers.get("content-type"),
        }, ActivityLevel.ERROR);
        c.status(statusCode);
        c.header("Content-Type", upstreamRes.headers.get("content-type") || "application/json");
        return c.body(responseText);
    }

    let clientResponseText = responseText;
    if (converter) {
        try {
            const clientRes = converter.convertResponse(responseJson);
            clientResponseText = JSON.stringify(clientRes);
        } catch (e) {
            console.error("[responseHandlerService] Failed to convert response format:", e);
            throw new customError.AppError(
                `Failed to convert upstream response format: ${e instanceof Error ? e.message : String(e)}`,
                502,
            );
        }
    }

    let normalizedUsage: ReturnType<typeof usageUtils.normalizeUsage> | null = null;
    try {
        normalizedUsage = usageUtils.normalizeUsage(upstreamFormat, responseJson.usage as Dict | null | undefined);
    } catch (e) {
        console.log("Failed to parse response for token stats:", e);
    }

    const usageJson = normalizedUsage ? usageUtils.serializeStoredUsage(normalizedUsage.recordUsage) : null;
    const cost = normalizedUsage
        ? usageUtils.calculateCost(model, normalizedUsage.promptTokens, normalizedUsage.outputTokens, normalizedUsage.cacheReadTokens)
        : 0;

    const recordStatus = SgRecordStatus.SUCCESS; // 非 2xx 与协议失败已在上面返回。
    // 非流式：首 token 时间 = 整体响应耗时
    const endedAt = Date.now();
    await recordService.update(record.id, {
        response_data: clientResponseText,
        status: recordStatus,
        usage: usageJson,
        end_at: new Date(endedAt),
        cost: cost,
        first_token_latency: endedAt - record.created_at.getTime(),
    });
    await requestActivityService.append(record.id, RequestActivityStage.RESULT,
        recordStatus === SgRecordStatus.SUCCESS ? "请求成功" : "请求失败",
        {
            status: recordStatus,
            upstream_status: statusCode,
            ...(recordStatus === SgRecordStatus.SUCCESS ? { cost } : {}),
        },
        recordStatus === SgRecordStatus.SUCCESS ? ActivityLevel.INFO : ActivityLevel.ERROR,
    );

    if (user.type !== "root" && statusCode === 200) {
        await userService.deductBalance(user.id, cost);
    }

    c.status(statusCode);
    c.header("Content-Type", "application/json");
    return c.body(clientResponseText);
}


function createAccumulator(format: ApiFormat, expectedChoices: number): AccumulatorBase {
    if (format === ApiFormat.ANTHROPIC) return new anthropicAccumulator.AnthropicAccumulator();
    if (format === ApiFormat.RESPONSES) return new responsesAccumulator.ResponsesAccumulator();
    return new openaiChatAccumulator.OpenAIChatAccumulator(expectedChoices);
}


function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}


function hasNonEmptyString(value: unknown): boolean {
    return typeof value === "string" && value.length > 0;
}


/**
 * 判定客户端协议的单个 SSE 帧是否已包含实质输出（区别于 message_start / ping / 空 role / 空容器等握手帧）。
 * 仅用于 probeUpstreamStream 决定何时提交下游，不改变 accumulator 的 TTFT 语义。
 */
function isSubstantiveStreamFrame(format: ApiFormat, frame: StreamFrame): boolean {
    if (frame.comment || !frame.data || frame.data === "[DONE]") return false;
    let parsed: Record<string, unknown> | null = null;
    try {
        parsed = asRecord(JSON.parse(frame.data));
    } catch {
        return false;
    }
    if (!parsed) return false;

    if (format === ApiFormat.ANTHROPIC) {
        const type = typeof parsed.type === "string" ? parsed.type : frame.event;
        if (type === "content_block_delta") {
            const delta = asRecord(parsed.delta);
            return !!delta && (
                hasNonEmptyString(delta.text)
                || hasNonEmptyString(delta.thinking)
                || hasNonEmptyString(delta.partial_json)
                || hasNonEmptyString(delta.signature)
                || delta.citation != null
            );
        }
        if (type === "content_block_start") {
            const block = asRecord(parsed.content_block);
            if (!block) return false;
            if (block.type === "text") return hasNonEmptyString(block.text);
            if (block.type === "thinking") return hasNonEmptyString(block.thinking);
            return true;
        }
        if (type === "message_delta") {
            return asRecord(parsed.delta)?.stop_reason != null;
        }
        return false;
    }

    if (format === ApiFormat.RESPONSES) {
        const type = typeof parsed.type === "string" ? parsed.type : frame.event;
        if (!type || type === "response.created" || type === "response.in_progress" || type === "response.queued"
            || type === "error" || type === "response.failed") {
            return false;
        }
        if (type === "response.output_item.added") {
            const item = asRecord(parsed.item);
            if (!item) return false;
            if (item.type === "message") {
                return Array.isArray(item.content) && item.content.some(entry => {
                    const part = asRecord(entry);
                    return !!part && (hasNonEmptyString(part.text) || hasNonEmptyString(part.refusal));
                });
            }
            if (item.type === "reasoning") {
                return (Array.isArray(item.summary) && item.summary.some(entry => hasNonEmptyString(asRecord(entry)?.text)))
                    || (Array.isArray(item.content) && item.content.some(entry => hasNonEmptyString(asRecord(entry)?.text)))
                    || hasNonEmptyString(item.encrypted_content);
            }
            return true;
        }
        if (type === "response.content_part.added" || type === "response.reasoning_summary_part.added") {
            const part = asRecord(parsed.part);
            return !!part && (hasNonEmptyString(part.text) || hasNonEmptyString(part.refusal));
        }
        if (type.endsWith(".delta")) {
            return hasNonEmptyString(parsed.delta);
        }
        if (type.endsWith(".done")) {
            return hasNonEmptyString(parsed.text)
                || hasNonEmptyString(parsed.arguments)
                || hasNonEmptyString(parsed.refusal)
                || type === "response.output_item.done";
        }
        return false;
    }

    const choices = parsed.choices;
    if (!Array.isArray(choices) || choices.length === 0) return false;
    return choices.some(entry => {
        const choice = asRecord(entry);
        if (!choice) return false;
        if (choice.finish_reason != null) return true;
        const delta = asRecord(choice.delta);
        if (!delta) return false;
        const functionCall = asRecord(delta.function_call);
        return hasNonEmptyString(delta.content)
            || hasNonEmptyString(delta.reasoning_content)
            || hasNonEmptyString(delta.reasoning)
            || hasNonEmptyString(delta.refusal)
            || delta.audio != null
            || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)
            || (!!functionCall && (
                hasNonEmptyString(functionCall.name) || hasNonEmptyString(functionCall.arguments)
            ));
    });
}


/** 前读只保留有限前导数据，不提交下游头，也不持久化被放弃的尝试。 */
async function probeUpstreamStream(
    upstream: Response, clientFormat: ApiFormat, upstreamFormat: ApiFormat, converter: BaseConverter | null,
    signal: AbortSignal, expectedChoices: number,
): Promise<StreamPrelude> {
    const idleMs = await configService.getNumber(ConfigKey.UPSTREAM_STREAM_IDLE_TIMEOUT_MS);
    const bufferLimit = await configService.getNumber(ConfigKey.SSE_MAX_BUFFER_BYTES);
    signal.throwIfAborted();
    const reader = upstream.body!.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    const detach = abortTimeoutUtil.onSignalAbort(signal, cancel);
    const prelude: StreamPrelude = {
        reader, decoder: new TextDecoder(), accumulator: createAccumulator(clientFormat, expectedChoices),
        frames: [], buffer: "", raw: "", ended: false, errorCode: null,
        detach,
        discard: () => { detach(); cancel(); },
    };
    let horizon: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<null>(resolve => { horizon = setTimeout(() => resolve(null), idleMs > 0 ? idleMs : 180_000); });
    let received = 0;
    let hasSubstantiveOutput = false;
    try {
        while (true) {
            const read = abortTimeoutUtil.readChunk(reader, idleMs);
            // Before any valid prelude, the read timeout itself is the failure, not a signal to commit.
            const result = await Promise.race([read, limit]);
            signal.throwIfAborted();
            if (result === null) {
                if (!prelude.frames.length) throw new abortTimeoutUtil.TaggedError(FailedCode.UPSTREAM_TIMEOUT, "Timed out waiting for an upstream SSE event");
                prelude.pending = read;
                return prelude;
            }
            prelude.ended = result.done;
            if (result.value) received += result.value.byteLength;
            const chunk = result.done ? prelude.decoder.decode() : prelude.decoder.decode(result.value, { stream: true });
            prelude.raw += chunk;
            const split = sseEventUtil.splitEvents(prelude.buffer + chunk, prelude.ended);
            prelude.buffer = split.remainingBuffer;
            if (bufferLimit > 0 && prelude.buffer.length * 3 > bufferLimit && Buffer.byteLength(prelude.buffer) > bufferLimit) {
                throw new abortTimeoutUtil.TaggedError(FailedCode.SSE_PARSE_ERROR, "Upstream SSE buffer limit exceeded");
            }
            for (const event of split.events) {
                const wasOutput = hasSubstantiveOutput || prelude.accumulator.isCompleted();
                const frames: StreamFrame[] = event.comment || !converter ? [event] : converter.convertStreamEvent(event.data, event.event, event.id);
                for (const frame of frames) {
                    if (frame.comment || frame.data) prelude.frames.push(frame);
                    if (!frame.comment && frame.data) {
                        prelude.accumulator.addEvent(frame);
                        if (isSubstantiveStreamFrame(clientFormat, frame)) hasSubstantiveOutput = true;
                    }
                }
                if (!wasOutput && prelude.accumulator.isErrored()) {
                    prelude.errorCode = upstreamFailureUtil.detectStreamFailureCode(upstreamFormat, event.data);
                    return prelude;
                }
            }
            if (prelude.ended || prelude.accumulator.isCompleted() || hasSubstantiveOutput
                || prelude.accumulator.isErrored() || received >= 256 * 1024) return prelude;
        }
    } catch (error) {
        prelude.discard();
        throw error;
    } finally {
        clearTimeout(horizon);
    }
}


/**
 * 流式响应：按客户端协议格式选择累加器（anthropic / responses / openai chat）。
 */
export async function handleStreamResponse(
    c: Context,
    upstreamRes: Response,
    record: SgRecord,
    model: SgModel,
    user: SgUser,
    format: ApiFormat,
    _upstreamFormat: ApiFormat = format,
    converter: BaseConverter | null = null,
    expectedChoiceCount = 1,
    control?: { prelude: StreamPrelude; beforeCommit: () => void; onFinalized: () => Promise<void> },
): Promise<Response> {
    const logStream = await streamLogService.prepareStreamLog(record);
    const accumulator = control?.prelude.accumulator ?? createAccumulator(format, expectedChoiceCount);
    try {
        control?.beforeCommit();
        control?.prelude.detach();
    } catch (error) { logStream?.end(); throw error; }

    return streamSSE(c, async (stream: SSEStreamingApi) => {
        try {
            const state = await runSSELoop(c, upstreamRes, stream, logStream, {
                recordId: Number(record.id),
                accumulator,
                converter,
                prelude: control?.prelude,
            });
            console.log(`[responseHandlerService] Stream ended, completed: ${state.accumulator.isCompleted()}, failedCode: ${state.failedCode}`);
            finalizeStreamResult(c, record, model, user, state, control?.onFinalized);
        } catch (error) {
            control?.prelude.discard();
            try {
                await recordService.markFailed(record.id, FailedCode.UNKNOWN, { response_data: abortTimeoutUtil.describeError(error) });
            } finally {
                await control?.onFinalized();
            }
        } finally {
            logStream?.end();
        }
    });
}


export default {
    readNonStreamResponseText,
    probeUpstreamStream,
    handleStreamResponse,
    handleNonStreamResponse,
};