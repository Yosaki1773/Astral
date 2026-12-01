/**
 * OpenAI Responses API SSE 消息累加器
 * 用于累积流式 Responses API 响应，生成完整的响应对象
 *
 * 事件处理逻辑：
 * - response.created       → 保存 id, model, created_at, object
 * - response.output_item.added  → 初始化 output 数组中对应位置的 item
 * - response.content_part.added → 初始化 content 数组中对应位置的 part
 * - response.output_text.delta  → 累积文本增量
 * - response.output_text.done   → 用完整文本覆盖（更可靠）
 * - response.output_item.done   → 更新 item status 和最终 content
 * - response.completed     → 用完整 response 对象覆盖（包含 usage）
 */

import type { ProtocolStreamEvent } from "../protocolConverter/protocolTypes";
import type { ResponsesStreamEvent } from "../protocolConverter/responsesTypes";
import { AccumulatorBase } from "./accumulatorBase";

interface ResponsesContentPart {
    type?: string;
    text?: string;
    annotations?: any[];
}

interface ResponsesOutputItem {
    id?: string;
    type?: string;
    role?: string;
    status?: string;
    content: ResponsesContentPart[];
    call_id?: string;
    name?: string;
    arguments?: string;
    encrypted_content?: string;
    summary?: Array<{ type: "summary_text"; text: string }>;
}

/**
 * 归一化后的 usage（统一 OpenAI 口径键：prompt_tokens 为含缓存的输入总量，cache_read_tokens 为其子集）。
 * 上游 Responses 原生键（input_tokens / input_tokens_details.cached_tokens）在落地时转换。
 * 缺失字段为 null，明确返回 0 则为 0（与 SgRecordUsage 同口径）。
 */
interface ResponsesUsage {
    prompt_tokens?: number | null;
    completion_tokens?: number | null;
    cache_read_tokens?: number | null;
}

interface ResponsesAccumulatedResponse {
    id?: string;
    object?: string;
    created_at?: number;
    model?: string;
    status?: string;
    incomplete_details?: { reason?: string } | null;
    output: ResponsesOutputItem[];
    usage?: ResponsesUsage;
    completed_at?: number;
}

export class ResponsesAccumulator extends AccumulatorBase {
    // 标记“模型已开始产出内容”的事件类型。
    // 这些事件出现即表示首个输出 token 已到达（区别于 response.created/in_progress 等前置控制事件）。
    private static OUTPUT_STARTED_EVENTS = new Set([
        "response.output_item.added",
        "response.content_part.added",
        "response.output_text.delta",
        "response.function_call_arguments.delta",
        "response.reasoning_summary_text.delta",
        "response.reasoning_summary_part.added",
    ]);

    private response: ResponsesAccumulatedResponse = {
        output: [],
    };


    /**
     * 添加一条 Responses API 客户端 SSE 事件（原始 data 字符串）
     * 内部解析为 ResponsesStreamEvent 并检测完成/错误/首个输出，与 OpenAIChatAccumulator.addEvent 同构。
     */
    addEvent(clientEvent: ProtocolStreamEvent): void {
        let event: Record<string, any>;
        try {
            event = JSON.parse(clientEvent.data) as ResponsesStreamEvent as Record<string, any>;
        } catch {
            this.markParseFailed();
            return;
        }
        const eventName = clientEvent.event;
        const type: string = event.type ?? "";

        if (ResponsesAccumulator.OUTPUT_STARTED_EVENTS.has(type)) {
            this.markOutputStarted();
        }

        if (this.isErrorEvent(event, eventName)) {
            this.markError(event);
            return;
        }

        if (type === "response.created" || type === "response.in_progress") {
            this.handleResponseCreated(event.response);
            return;
        }

        if (type === "response.output_item.added" || type === "response.output_item.done") {
            this.applyOutputItem(event.output_index ?? 0, event.item);
            return;
        }

        if (type === "response.content_part.added") {
            this.handleContentPartAdded(event.output_index ?? 0, event.content_index ?? 0, event.part);
            return;
        }

        if (type === "response.output_text.delta") {
            this.handleOutputTextDelta(event.output_index ?? 0, event.content_index ?? 0, event.delta ?? "");
            return;
        }

        if (type === "response.output_text.done") {
            this.handleOutputTextDone(event.output_index ?? 0, event.content_index ?? 0, event.text ?? "");
            return;
        }

        if (type === "response.function_call_arguments.delta" || type === "response.function_call_arguments.done") {
            const index = event.output_index ?? 0;
            this.ensureOutputItem(index);
            const item = this.response.output[index];
            if (type.endsWith(".delta")) item.arguments = (item.arguments ?? "") + (event.delta ?? "");
            else if (typeof event.arguments === "string") item.arguments = event.arguments;
            return;
        }

        if (type.startsWith("response.reasoning_summary_")) {
            const index = event.output_index ?? 0;
            const summaryIndex = event.summary_index ?? 0;
            this.ensureOutputItem(index);
            const summary = this.response.output[index].summary ??= [];
            while (summary.length <= summaryIndex) summary.push({ type: "summary_text", text: "" });
            const part = summary[summaryIndex];
            if (type === "response.reasoning_summary_text.delta") part.text += event.delta ?? "";
            else if (typeof event.text === "string") part.text = event.text;
            else if (typeof event.part?.text === "string") part.text = event.part.text;
            return;
        }

        if (type === "response.completed" || type === "response.incomplete") {
            this.markCompleted();
            this.handleResponseCompleted(event.response);
            if (type === "response.incomplete") this.response.status = "incomplete";
            return;
        }
    }


    // error 用 != null 判定：Responses 的 response 对象本身带 error: null（正常时），
    // 显式的 null 不是错误，只有非空 error 才算
    private isErrorEvent(event: Record<string, any>, eventName?: string): boolean {
        return eventName === "error"
            || event.type === "error"
            || event.type === "response.failed"
            || event.error != null;
    }


    private handleResponseCreated(responseObj: Record<string, any> | undefined): void {
        if (!responseObj) return;
        if (responseObj.id) this.response.id = responseObj.id;
        if (responseObj.object) this.response.object = responseObj.object;
        if (responseObj.created_at) this.response.created_at = responseObj.created_at;
        if (responseObj.model) this.response.model = responseObj.model;
        if (responseObj.status) this.response.status = responseObj.status;
    }


    private ensureOutputItem(outputIndex: number): void {
        while (this.response.output.length <= outputIndex) {
            this.response.output.push({ content: [] });
        }
    }


    private applyOutputItem(outputIndex: number, item: Partial<ResponsesOutputItem> | undefined): void {
        if (!item) return;
        this.ensureOutputItem(outputIndex);
        const existing = this.response.output[outputIndex];
        this.response.output[outputIndex] = { ...existing, ...item, content: item.content ?? existing.content };
    }


    private handleContentPartAdded(
        outputIndex: number,
        contentIndex: number,
        part: Record<string, any> | undefined,
    ): void {
        this.ensureOutputItem(outputIndex);
        const item = this.response.output[outputIndex];

        while (item.content.length <= contentIndex) {
            item.content.push({});
        }

        if (part) {
            item.content[contentIndex] = {
                type: part.type ?? item.content[contentIndex].type,
                text: part.text ?? item.content[contentIndex].text ?? "",
                annotations: part.annotations ?? item.content[contentIndex].annotations ?? [],
            };
        }
    }


    private handleOutputTextDelta(outputIndex: number, contentIndex: number, delta: string): void {
        this.ensureOutputItem(outputIndex);
        const item = this.response.output[outputIndex];

        while (item.content.length <= contentIndex) {
            item.content.push({ text: "" });
        }

        item.content[contentIndex].text = (item.content[contentIndex].text ?? "") + delta;
    }


    private handleOutputTextDone(outputIndex: number, contentIndex: number, text: string): void {
        this.ensureOutputItem(outputIndex);
        const item = this.response.output[outputIndex];

        while (item.content.length <= contentIndex) {
            item.content.push({});
        }

        // 用完整文本覆盖增量累积的结果，确保准确
        item.content[contentIndex].text = text;
    }


    /**
     * Responses 原生 usage → 归一化口径（prompt_tokens 总量含缓存 / completion_tokens / cache_read_tokens）
     */
    private toCanonicalUsage(usage: Record<string, any> | undefined): ResponsesUsage | undefined {
        if (!usage) return undefined;
        return {
            prompt_tokens: usage.input_tokens ?? null,
            completion_tokens: usage.output_tokens ?? null,
            cache_read_tokens: (usage.input_tokens_details as Record<string, any> | undefined)?.cached_tokens ?? null,
        };
    }


    private handleResponseCompleted(responseObj: Record<string, any> | undefined): void {
        if (!responseObj) return;
        // response.completed 包含最终完整的 response 对象，直接覆盖
        if (responseObj.id) this.response.id = responseObj.id;
        if (responseObj.object) this.response.object = responseObj.object;
        if (responseObj.created_at) this.response.created_at = responseObj.created_at;
        if (responseObj.model) this.response.model = responseObj.model;
        if (responseObj.status) this.response.status = responseObj.status;
        if (responseObj.incomplete_details !== undefined) this.response.incomplete_details = responseObj.incomplete_details;
        if (Array.isArray(responseObj.output) && (responseObj.output.length > 0 || this.response.output.length === 0)) {
            this.response.output = responseObj.output;
        }
        if (responseObj.usage) this.response.usage = this.toCanonicalUsage(responseObj.usage);
        if (responseObj.completed_at) this.response.completed_at = responseObj.completed_at;
    }


    /**
     * 获取当前累积的完整响应对象
     */
    getResponse(): ResponsesAccumulatedResponse {
        return this.response;
    }


    /**
     * 获取最终 usage
     */
    getUsage(): ResponsesUsage | null {
        return this.response.usage ?? null;
    }


    /**
     * 获取首个消息输出项的纯文本内容，跳过 reasoning / function_call。
     */
    getText(): string {
        const firstItem = this.response.output.find(item => Array.isArray(item?.content) && item.content.length > 0);
        if (!firstItem) return "";
        return firstItem.content
            .filter((p) => p.type === "output_text" || p.text !== undefined)
            .map((p) => p.text ?? "")
            .join("");
    }


    /**
     * 重置累加器
     */
    reset(): void {
        this.response = { output: [] };
        this.resetState();
    }
}

export default {
    ResponsesAccumulator,
};
