import protocolConverterUtil from "./protocolConverterUtil";
import { BaseConverter } from "./BaseConverter";
import type {
    AnthropicRequest,
    AnthropicResponse,
    AnthropicContentBlock,
    ProtocolStreamEvent,
} from "./protocolTypes";
import type {
    ResponsesRequest,
    ResponsesNonStreamResponse,
    ResponsesOutputItem,
    ResponsesInputItem,
    ResponsesContentPart,
    ResponsesEventError,
    ResponsesEventResponseFailed,
} from "./responsesTypes";
import {
    buildThinkingConfigFromAnthropic,
    thinkingConfigToOpenAIResponses,
} from "./thinkingConfig";

interface AnthropicStreamBlockState {
    blockIndex: number;
    outputIndex: number;
    subIndex: number;
    itemId?: string;
    type: "text" | "tool_use" | "thinking";
    closed: boolean;
}

/**
 * Anthropic → Responses API 转换器
 *
 * 负责：
 * 1. convertRequest:  Anthropic 请求 → Responses 请求
 * 2. convertResponse: Responses 非流式响应 → Anthropic 非流式响应
 * 3. convertStreamEvent: Responses 流式 SSE → Anthropic 流式 SSE
 */
export class AnthropicToResponsesConverter extends BaseConverter {
    private nextBlockIndex = 0;
    private blocksByKey = new Map<string, AnthropicStreamBlockState>();
    private blockByItemId = new Map<string, AnthropicStreamBlockState>();
    private startUsage?: ResponsesNonStreamResponse["usage"];

    // ─── 请求转换 ───

    public convertRequest(req: AnthropicRequest): ResponsesRequest {
        const input: ResponsesInputItem[] = [];

        // system → instructions
        let instructions: string | undefined;
        if (req.system) {
            if (typeof req.system === "string") {
                instructions = req.system;
            } else if (Array.isArray(req.system)) {
                instructions = req.system.map((s) => s.text).join("\n\n");
            }
        }

        // messages → input items
        for (const msg of req.messages) {
            if (msg.role === "user") {
                if (typeof msg.content === "string") {
                    input.push({
                        type: "message",
                        role: "user",
                        content: [{ type: "input_text", text: msg.content }],
                    });
                } else if (Array.isArray(msg.content)) {
                    const parts: ResponsesContentPart[] = [];
                    const flushParts = () => {
                        if (parts.length > 0) {
                            input.push({ type: "message", role: "user", content: parts.splice(0) });
                        }
                    };
                    for (const block of msg.content) {
                        if (block.type === "text") {
                            parts.push({ type: "input_text", text: block.text || "" });
                        } else if (block.type === "image") {
                            parts.push({ type: "input_image", image_url: protocolConverterUtil.anthropicImageSourceToUrl(block.source) });
                        } else if (block.type === "tool_result") {
                            flushParts();
                            input.push({ type: "function_call_output", call_id: block.tool_use_id || "", output: this.convertToolResultOutput(block.content) });
                        }
                    }
                    flushParts();
                }
            } else if (msg.role === "assistant") {
                if (typeof msg.content === "string") {
                    input.push({
                        type: "message",
                        role: "assistant",
                        content: [{ type: "output_text", text: msg.content }],
                    });
                } else if (Array.isArray(msg.content)) {
                    for (const block of msg.content) {
                        if (block.type === "text") {
                            input.push({
                                type: "message",
                                role: "assistant",
                                content: [{ type: "output_text", text: block.text || "" }],
                            });
                        } else if (block.type === "thinking") {
                            input.push({
                                type: "reasoning",
                                summary: block.thinking ? [{ type: "summary_text", text: block.thinking }] : [],
                                encrypted_content: block.signature || "",
                            });
                        } else if (block.type === "tool_use") {
                            input.push({
                                type: "function_call",
                                call_id: block.id || `call_${Date.now()}`,
                                name: block.name || "",
                                arguments: JSON.stringify(block.input || {}),
                            });
                        }
                    }
                }
            }
        }

        const responsesReq: ResponsesRequest = {
            model: req.model,
            input,
            stream: req.stream,
            max_output_tokens: req.max_tokens,
        };

        if (instructions) {
            responsesReq.instructions = instructions;
        }

        if (req.temperature !== undefined) {
            responsesReq.temperature = req.temperature;
        }
        if (req.top_p !== undefined) {
            responsesReq.top_p = req.top_p;
        }

        // tools
        if (req.tools && req.tools.length > 0) {
            responsesReq.tools = req.tools.map((t) => ({
                type: "function",
                name: t.name,
                description: t.description,
                parameters: t.input_schema,
            }));
        }

        // tool_choice
        if (req.tool_choice) {
            switch (req.tool_choice.type) {
                case "auto":
                    responsesReq.tool_choice = "auto";
                    break;
                case "any":
                    responsesReq.tool_choice = "required";
                    break;
                case "tool":
                    responsesReq.tool_choice = { type: "function", name: req.tool_choice.name || "" };
                    break;
            }
        }

        const reasoning = thinkingConfigToOpenAIResponses(
            buildThinkingConfigFromAnthropic(req.thinking, req.output_config),
        );
        if (reasoning) {
            responsesReq.reasoning = reasoning;
        }

        return responsesReq;
    }

    private convertToolResultOutput(content: string | AnthropicContentBlock[] | undefined): string | ResponsesContentPart[] {
        if (!content || typeof content === "string") return content || "";
        const parts: ResponsesContentPart[] = [];
        for (const block of content) {
            if (block.type === "text" && block.text) {
                parts.push({ type: "input_text", text: block.text });
            } else if (block.type === "image") {
                parts.push({ type: "input_image", image_url: protocolConverterUtil.anthropicImageSourceToUrl(block.source) });
            }
        }
        return parts.length > 0 ? parts : "";
    }


    // ─── 非流式响应转换 ───

    public convertResponse(upstreamRes: ResponsesNonStreamResponse, requestId?: string): AnthropicResponse {
        const content: AnthropicContentBlock[] = [];

        for (const item of upstreamRes.output) {
            if (item.type === "message") {
                for (const part of item.content) {
                    if (part.type === "output_text") {
                        content.push({ type: "text", text: part.text });
                    }
                }
            } else if (item.type === "function_call") {
                content.push({
                    type: "tool_use",
                    id: item.call_id || item.id,
                    name: item.name,
                    input: this.safeParseArgs(item.arguments),
                });
            } else if (item.type === "reasoning") {
                const thinkingText = item.summary?.map((s) => s.text).join("\n") || "";
                if (thinkingText) {
                    content.push({
                        type: "thinking",
                        thinking: thinkingText,
                        signature: item.encrypted_content || "",
                    });
                }
            }
        }

        // Determine stop_reason
        let stopReason: AnthropicResponse["stop_reason"] = "end_turn";
        const hasToolUse = content.some((b) => b.type === "tool_use");
        if (upstreamRes.status === "incomplete") {
            if (upstreamRes.incomplete_details?.reason !== "content_filter") stopReason = "max_tokens";
        } else if (hasToolUse) {
            stopReason = "tool_use";
        }

        const finalId = requestId || upstreamRes.id;

        const inputTokens = upstreamRes.usage?.input_tokens || 0;
        const cacheReadTokens = upstreamRes.usage?.input_tokens_details?.cached_tokens;
        const nonCachedInputTokens = Math.max(0, inputTokens - (cacheReadTokens ?? 0));

        return {
            id: finalId.startsWith("msg_") ? finalId : `msg_${finalId.replace("resp_", "")}`,
            type: "message",
            role: "assistant",
            content,
            model: upstreamRes.model,
            stop_reason: stopReason,
            usage: {
                input_tokens: nonCachedInputTokens,
                output_tokens: upstreamRes.usage?.output_tokens || 0,
                ...(cacheReadTokens !== undefined ? { cache_read_input_tokens: cacheReadTokens } : {}),
            },
        };
    }

    // ─── 流式响应转换：Responses SSE → Anthropic SSE ───

    protected doConvertStreamEvent(data: Record<string, unknown>): ProtocolStreamEvent[] {
        const eventType = data.type as string || "";
        const out: ProtocolStreamEvent[] = [];

        switch (eventType) {
            // 上游失败统一转成 Anthropic 的 error 事件：客户端和累加器都按 event: error 认失败
            case "error":
            case "response.failed": {
                const failedEvent = data as unknown as ResponsesEventError | ResponsesEventResponseFailed;
                const rawError = failedEvent.type === "response.failed"
                    ? failedEvent.response?.error
                    : failedEvent;
                out.push({
                    event: "error",
                    data: JSON.stringify({
                        type: "error",
                        error: {
                            // Responses 的错误对象是 { code, message }；Anthropic 的 error.type 用
                            // 它自己的错误名，这里沿用上游的 code，缺失时退回通用 api_error
                            type: rawError?.code ?? "api_error",
                            message: rawError?.message ?? "Upstream error",
                        },
                    }),
                });
                break;
            }

            case "response.created": {
                const resp = data.response as Partial<ResponsesNonStreamResponse> | undefined;
                this.responseId = resp?.id || this.responseId;
                this.startUsage = resp?.usage;
                if (resp?.model) this.updateModel(resp.model);
                const startUsage = this.toAnthropicUsage();
                this.nextBlockIndex = 0;
                this.blocksByKey.clear();
                this.blockByItemId.clear();

                // message_start
                out.push({
                    data: JSON.stringify({
                        type: "message_start",
                        message: {
                            id: this.responseId.startsWith("msg_") ? this.responseId : `msg_${this.responseId.replace("resp_", "")}`,
                            type: "message",
                            role: "assistant",
                            content: [],
                            model: this.requestModel,
                            stop_reason: null,
                            usage: {
                                ...startUsage,
                                output_tokens: 0,
                            },
                        },
                    }),
                    event: "message_start",
                });
                break;
            }

            case "response.output_item.added": {
                const item = data.item as Partial<ResponsesOutputItem> | undefined;
                if (!item) break;
                const outputIndex = (data.output_index as number | undefined) ?? 0;

                if (item.type === "message") {
                    const block = this.openBlock(outputIndex, 0, "text", item.id);
                    out.push({
                        data: JSON.stringify({
                            type: "content_block_start",
                            index: block.blockIndex,
                            content_block: { type: "text", text: "" },
                        }),
                        event: "content_block_start",
                    });
                } else if (item.type === "function_call") {
                    const block = this.openBlock(outputIndex, 0, "tool_use", item.id);
                    out.push({
                        data: JSON.stringify({
                            type: "content_block_start",
                            index: block.blockIndex,
                            content_block: {
                                type: "tool_use",
                                id: item.call_id || item.id,
                                name: item.name,
                                input: {},
                            },
                        }),
                        event: "content_block_start",
                    });
                } else if (item.type === "reasoning") {
                    const block = this.openBlock(outputIndex, 0, "thinking", item.id);
                    out.push({
                        data: JSON.stringify({
                            type: "content_block_start",
                            index: block.blockIndex,
                            content_block: {
                                type: "thinking",
                                thinking: "",
                            },
                        }),
                        event: "content_block_start",
                    });
                }
                break;
            }

            case "response.content_part.added": {
                const outputIndex = (data.output_index as number | undefined) ?? 0;
                const contentIndex = (data.content_index as number | undefined) ?? 0;
                const itemId = data.item_id as string | undefined;
                if (!this.blocksByKey.has(`${outputIndex}:${contentIndex}`)) {
                    const block = this.openBlock(outputIndex, contentIndex, "text", itemId);
                    out.push({
                        data: JSON.stringify({
                            type: "content_block_start",
                            index: block.blockIndex,
                            content_block: { type: "text", text: "" },
                        }),
                        event: "content_block_start",
                    });
                }
                break;
            }

            case "response.reasoning_summary_part.added": {
                const outputIndex = (data.output_index as number | undefined) ?? 0;
                const summaryIndex = (data.summary_index as number | undefined) ?? 0;
                const itemId = data.item_id as string | undefined;
                if (!this.blocksByKey.has(`${outputIndex}:${summaryIndex}`)) {
                    const block = this.openBlock(outputIndex, summaryIndex, "thinking", itemId);
                    out.push({
                        data: JSON.stringify({
                            type: "content_block_start",
                            index: block.blockIndex,
                            content_block: { type: "thinking", thinking: "" },
                        }),
                        event: "content_block_start",
                    });
                }
                break;
            }

            case "response.output_text.delta": {
                const block = this.resolveBlock(
                    (data.output_index as number | undefined) ?? 0,
                    (data.content_index as number | undefined) ?? 0,
                    data.item_id as string | undefined,
                );
                if (!block || block.closed) break;
                out.push({
                    data: JSON.stringify({
                        type: "content_block_delta",
                        index: block.blockIndex,
                        delta: { type: "text_delta", text: (data.delta as string | undefined) || "" },
                    }),
                    event: "content_block_delta",
                });
                break;
            }

            case "response.function_call_arguments.delta": {
                const block = this.resolveBlock(
                    (data.output_index as number | undefined) ?? 0,
                    0,
                    data.item_id as string | undefined,
                );
                if (!block || block.closed) break;
                out.push({
                    data: JSON.stringify({
                        type: "content_block_delta",
                        index: block.blockIndex,
                        delta: { type: "input_json_delta", partial_json: (data.delta as string | undefined) || "" },
                    }),
                    event: "content_block_delta",
                });
                break;
            }

            case "response.reasoning_summary_text.delta": {
                const block = this.resolveBlock(
                    (data.output_index as number | undefined) ?? 0,
                    (data.summary_index as number | undefined) ?? 0,
                    data.item_id as string | undefined,
                );
                if (!block || block.closed) break;
                out.push({
                    data: JSON.stringify({
                        type: "content_block_delta",
                        index: block.blockIndex,
                        delta: { type: "thinking_delta", thinking: (data.delta as string | undefined) || "" },
                    }),
                    event: "content_block_delta",
                });
                break;
            }

            case "response.output_text.done":
            case "response.content_part.done":
                // 不需要特别处理，output_item.done 会统一收尾未关闭的块
                break;

            case "response.function_call_arguments.done": {
                const block = this.resolveBlock(
                    (data.output_index as number | undefined) ?? 0,
                    0,
                    data.item_id as string | undefined,
                );
                if (block) this.closeBlock(block, out);
                break;
            }

            case "response.output_item.done": {
                const item = data.item as Partial<ResponsesOutputItem> | undefined;
                if (!item) break;
                const outputIndex = (data.output_index as number | undefined) ?? 0;

                for (const block of this.blocksByKey.values()) {
                    if (block.outputIndex === outputIndex) this.closeBlock(block, out);
                }
                break;
            }

            case "response.completed":
            case "response.incomplete": {
                const resp = data.response as Partial<ResponsesNonStreamResponse> | undefined;
                const finalUsage = this.toAnthropicUsage(resp?.usage);
                for (const block of this.blocksByKey.values()) this.closeBlock(block, out);

                // 判断 stop_reason
                let stopReason = "end_turn";
                if (eventType === "response.incomplete" || resp?.status === "incomplete") {
                    if (resp?.incomplete_details?.reason !== "content_filter") {
                        stopReason = "max_tokens";
                    }
                } else if (resp?.output) {
                    const hasToolUse = resp.output.some((o) => o.type === "function_call");
                    if (hasToolUse) stopReason = "tool_use";
                }

                // message_delta + message_stop
                out.push({
                    data: JSON.stringify({
                        type: "message_delta",
                        delta: { stop_reason: stopReason },
                        usage: finalUsage,
                    }),
                    event: "message_delta",
                });
                out.push({
                    data: JSON.stringify({ type: "message_stop" }),
                    event: "message_stop",
                });
                break;
            }
        }

        return out;
    }


    private toAnthropicUsage(usage?: ResponsesNonStreamResponse["usage"]) {
        const input = usage?.input_tokens ?? this.startUsage?.input_tokens ?? 0;
        const cached = usage?.input_tokens_details?.cached_tokens ?? this.startUsage?.input_tokens_details?.cached_tokens;
        return {
            input_tokens: Math.max(0, input - (cached ?? 0)),
            output_tokens: usage?.output_tokens ?? 0,
            ...(cached !== undefined ? { cache_read_input_tokens: cached } : {}),
        };
    }

    private closeBlock(block: AnthropicStreamBlockState, out: ProtocolStreamEvent[]): void {
        if (block.closed) return;
        block.closed = true;
        out.push({
            data: JSON.stringify({ type: "content_block_stop", index: block.blockIndex }),
            event: "content_block_stop",
        });
    }

    private openBlock(
        outputIndex: number,
        subIndex: number,
        type: AnthropicStreamBlockState["type"],
        itemId?: string,
    ): AnthropicStreamBlockState {
        const key = `${outputIndex}:${subIndex}`;
        const existing = this.blocksByKey.get(key);
        if (existing) return existing;

        const block: AnthropicStreamBlockState = {
            blockIndex: this.nextBlockIndex++,
            outputIndex,
            subIndex,
            itemId,
            type,
            closed: false,
        };
        this.blocksByKey.set(key, block);
        if (itemId && !this.blockByItemId.has(itemId)) {
            this.blockByItemId.set(itemId, block);
        }
        return block;
    }


    private resolveBlock(
        outputIndex: number,
        subIndex: number,
        itemId?: string,
    ): AnthropicStreamBlockState | undefined {
        const byKey = this.blocksByKey.get(`${outputIndex}:${subIndex}`);
        if (byKey && (!itemId || !byKey.itemId || byKey.itemId === itemId)) {
            return byKey;
        }
        if (itemId) {
            return this.blockByItemId.get(itemId);
        }
        return byKey;
    }
    private safeParseArgs(args: string): Record<string, unknown> {
        try {
            const parsed = JSON.parse(args);
            return typeof parsed === "object" && parsed !== null ? parsed : {};
        } catch {
            return {};
        }
    }
}
