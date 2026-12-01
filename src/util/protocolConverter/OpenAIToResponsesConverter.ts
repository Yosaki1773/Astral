import customError from "../../customError";
import protocolConverterUtil from "./protocolConverterUtil";
import { BaseConverter } from "./BaseConverter";
import type {
    OpenAIRequest,
    OpenAIResponse,
    ProtocolStreamEvent,
} from "./protocolTypes";
import type {
    ResponsesRequest,
    ResponsesNonStreamResponse,
    ResponsesInputItem,
    ResponsesContentPart,
    ResponsesEventResponseFailed,
} from "./responsesTypes";
import {
    buildThinkingConfigFromOpenAI,
    thinkingConfigToOpenAIResponses,
} from "./thinkingConfig";

/**
 * OpenAI Chat Completions → Responses API 转换器
 *
 * 负责：
 * 1. convertRequest:  OpenAI 请求 → Responses 请求
 * 2. convertResponse: Responses 非流式响应 → OpenAI 非流式响应
 * 3. convertStreamEvent: Responses 流式 SSE → OpenAI 流式 SSE
 */
export class OpenAIToResponsesConverter extends BaseConverter {
    private isFirstChunk = true;
    private hasToolCalls = false;
    private streamCreated = 0;
    private toolChatIndexByKey = new Map<string, number>();
    private nextToolChatIndex = 0;
    private lastToolChatIndex: number | null = null;
    private pendingFinishReason: string | null = null;

    // ─── 请求转换 ───

    public convertRequest(req: OpenAIRequest): ResponsesRequest {
        const input: ResponsesInputItem[] = [];
        let instructions: string | undefined;

        for (const msg of req.messages) {
            if (msg.role === "system") {
                // system message → instructions
                if (typeof msg.content === "string") {
                    instructions = instructions ? `${instructions}\n${msg.content}` : msg.content;
                }
            } else if (msg.role === "user") {
                if (typeof msg.content === "string") {
                    input.push({
                        type: "message",
                        role: "user",
                        content: [{ type: "input_text", text: msg.content }],
                    });
                } else if (Array.isArray(msg.content)) {
                    // 多模态内容
                    const contentParts: ResponsesContentPart[] = [];
                    for (const part of msg.content) {
                        if (part.type === "text") {
                            contentParts.push({ type: "input_text", text: part.text });
                        } else if (part.type === "image_url") {
                            const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
                            if (!url) throw new customError.AppError("image_url.url is required for image protocol conversion", 400);
                            contentParts.push({ type: "input_image", image_url: url });
                        } else {
                            throw new customError.AppError(`Unsupported OpenAI content part type for protocol conversion: ${(part as { type?: string }).type ?? "unknown"}`, 400);
                        }
                    }
                    if (contentParts.length > 0) {
                        input.push({
                            type: "message",
                            role: "user",
                            content: contentParts,
                        });
                    }
                }
            } else if (msg.role === "assistant") {
                // assistant message
                if (msg.tool_calls) {
                    // 有 tool_calls 时，分别添加文本和 function_call
                    if (msg.content && typeof msg.content === "string") {
                        input.push({
                            type: "message",
                            role: "assistant",
                            content: [{ type: "output_text", text: msg.content }],
                        });
                    }
                    for (const tc of msg.tool_calls) {
                        input.push({
                            type: "function_call",
                            call_id: tc.id,
                            name: tc.function.name,
                            arguments: tc.function.arguments,
                            ...protocolConverterUtil.copyToolCallSignatureMetadata(tc),
                        });
                    }
                } else if (msg.content && typeof msg.content === "string") {
                    input.push({
                        type: "message",
                        role: "assistant",
                        content: [{ type: "output_text", text: msg.content }],
                    });
                }
            } else if (msg.role === "tool") {
                // tool message → function_call_output
                input.push({
                    type: "function_call_output",
                    call_id: msg.tool_call_id || "",
                    output: typeof msg.content === "string" ? msg.content : "",
                });
            }
        }

        const responsesReq: ResponsesRequest = {
            model: req.model,
            input,
            stream: req.stream,
        };

        if (instructions) {
            responsesReq.instructions = instructions;
        }
        if (req.max_tokens !== undefined) {
            responsesReq.max_output_tokens = req.max_tokens;
        }
        if (req.temperature !== undefined) {
            responsesReq.temperature = req.temperature;
        }
        if (req.top_p !== undefined) {
            responsesReq.top_p = req.top_p;
        }

        // tools
        if (req.tools && req.tools.length > 0) {
            responsesReq.tools = req.tools
                .filter((t) => t.type === "function")
                .map((t) => ({
                    type: "function",
                    name: t.function.name,
                    description: t.function.description,
                    parameters: t.function.parameters || {},
                }));
        }

        // tool_choice
        if (req.tool_choice) {
            if (req.tool_choice === "auto") {
                responsesReq.tool_choice = "auto";
            } else if (req.tool_choice === "required") {
                responsesReq.tool_choice = "required";
            } else if (req.tool_choice === "none") {
                responsesReq.tool_choice = "none";
            } else if (typeof req.tool_choice === "object" && req.tool_choice.type === "function") {
                responsesReq.tool_choice = {
                    type: "function",
                    name: req.tool_choice.function?.name || "",
                };
            }
        }

        // reasoning_effort → reasoning
        if (req.reasoning_effort) {
            const reasoning = thinkingConfigToOpenAIResponses(
                buildThinkingConfigFromOpenAI(req.reasoning_effort),
            );
            if (reasoning) {
                responsesReq.reasoning = reasoning;
            }
        }

        return responsesReq;
    }

    // ─── 非流式响应转换 ───

    public convertResponse(upstreamRes: ResponsesNonStreamResponse, requestId?: string): OpenAIResponse {
        let content: string | null = null;
        let reasoningContent: string | null = null;
        const toolCalls: OpenAIResponse["choices"][0]["message"]["tool_calls"] = [];
        let finishReason: OpenAIResponse["choices"][0]["finish_reason"] = "stop";

        for (const item of upstreamRes.output) {
            if (item.type === "message") {
                for (const part of item.content) {
                    if (part.type === "output_text") {
                        content = part.text;
                    }
                }
            } else if (item.type === "function_call") {
                toolCalls.push({
                    id: item.call_id || item.id,
                    type: "function",
                    function: {
                        name: item.name,
                        arguments: item.arguments,
                    },
                    ...protocolConverterUtil.copyToolCallSignatureMetadata(item),
                });
                finishReason = "tool_calls";
            } else if (item.type === "reasoning") {
                const thinkingText = item.summary?.map((s) => s.text).join("\n") || "";
                if (thinkingText) {
                    reasoningContent = thinkingText;
                }
            }
        }

        if (upstreamRes.status === "incomplete") {
            finishReason = upstreamRes.incomplete_details?.reason === "content_filter" ? "content_filter" : "length";
        }
        const finalId = requestId || upstreamRes.id;
        const responseId = finalId.startsWith("chatcmpl-") ? finalId : `chatcmpl-${finalId.replace("resp_", "")}`;

        const inputTokens = upstreamRes.usage?.input_tokens || 0;
        const outputTokens = upstreamRes.usage?.output_tokens || 0;
        const totalTokens = upstreamRes.usage?.total_tokens || (inputTokens + outputTokens);
        const cachedTokens = upstreamRes.usage?.input_tokens_details?.cached_tokens;
        const reasoningTokens = upstreamRes.usage?.output_tokens_details?.reasoning_tokens;

        const usage: OpenAIResponse["usage"] = {
            prompt_tokens: inputTokens,
            completion_tokens: outputTokens,
            total_tokens: totalTokens,
        };

        if (cachedTokens !== undefined) {
            usage.prompt_tokens_details = { cached_tokens: cachedTokens };
        }
        if (reasoningTokens !== undefined) {
            usage.completion_tokens_details = { reasoning_tokens: reasoningTokens };
        }

        const message: OpenAIResponse["choices"][0]["message"] = {
            role: "assistant",
            content,
        };

        if (reasoningContent) {
            message.reasoning_content = reasoningContent;
        }
        if (toolCalls.length > 0) {
            message.tool_calls = toolCalls;
        }

        return {
            id: responseId,
            object: "chat.completion",
            created: upstreamRes.created_at || Math.floor(Date.now() / 1000),
            model: upstreamRes.model || this.requestModel,
            choices: [{
                index: 0,
                message,
                finish_reason: finishReason,
            }],
            usage,
        };
    }

    // ─── 流式响应转换：Responses SSE → OpenAI SSE ───

    protected doConvertStreamEvent(data: Record<string, unknown>, rawDataStr: string): ProtocolStreamEvent[] {
        const out: ProtocolStreamEvent[] = [];
        const eventType = data.type as string;

        switch (eventType) {
            case "response.failed": {
                const event = data as unknown as ResponsesEventResponseFailed;
                return [{ event: "error", data: JSON.stringify({ error: event.response?.error ?? { message: "Upstream response failed" } }) }];
            }
            case "response.created": {
                // 发送首个 chunk（包含 role）
                const response = data.response as Partial<ResponsesNonStreamResponse> | undefined;
                if (response?.model) this.updateModel(response.model);
                if (response?.id) this.updateResponseId(response.id);
                this.streamCreated = response?.created_at || this.getStreamCreated();

                out.push({
                    data: JSON.stringify({
                        id: this.getChatId(),
                        object: "chat.completion.chunk",
                        created: this.getStreamCreated(),
                        model: this.requestModel,
                        choices: [{
                            index: 0,
                            delta: { role: "assistant", content: "" },
                            finish_reason: null,
                        }],
                    }),
                });
                break;
            }

            case "response.output_item.added": {
                const item = data.item as any;
                if (item?.type === "function_call") {
                    this.hasToolCalls = true;
                    // 新的 tool call
                    out.push({
                        data: JSON.stringify({
                            id: this.getChatId(),
                            object: "chat.completion.chunk",
                            created: this.getStreamCreated(),
                            model: this.requestModel,
                            choices: [{
                                index: 0,
                                delta: {
                                    tool_calls: [{
                                        index: this.resolveToolChatIndex(data, item),
                                        id: item.call_id || item.id,
                                        type: "function",
                                        function: {
                                            name: item.name,
                                            arguments: "",
                                        },
                                    }],
                                },
                                finish_reason: null,
                            }],
                        }),
                    });
                }
                break;
            }

            case "response.output_text.delta": {
                const delta = data.delta as string;
                if (delta) {
                    out.push({
                        data: JSON.stringify({
                            id: this.getChatId(),
                            object: "chat.completion.chunk",
                            created: this.getStreamCreated(),
                            model: this.requestModel,
                            choices: [{
                                index: 0,
                                delta: { content: delta },
                                finish_reason: null,
                            }],
                        }),
                    });
                }
                break;
            }

            case "response.function_call_arguments.delta": {
                const delta = data.delta as string;
                if (delta) {
                    out.push({
                        data: JSON.stringify({
                            id: this.getChatId(),
                            object: "chat.completion.chunk",
                            created: this.getStreamCreated(),
                            model: this.requestModel,
                            choices: [{
                                index: 0,
                                delta: {
                                    tool_calls: [{
                                        index: this.resolveToolChatIndex(data),
                                        function: { arguments: delta },
                                    }],
                                },
                                finish_reason: null,
                            }],
                        }),
                    });
                }
                break;
            }

            case "response.reasoning_summary_text.delta": {
                const delta = data.delta as string;
                if (delta) {
                    out.push({
                        data: JSON.stringify({
                            id: this.getChatId(),
                            object: "chat.completion.chunk",
                            created: this.getStreamCreated(),
                            model: this.requestModel,
                            choices: [{
                                index: 0,
                                delta: { reasoning_content: delta },
                                finish_reason: null,
                            }],
                        }),
                    });
                }
                break;
            }

            case "response.output_text.done":
            case "response.function_call_arguments.done":
            case "response.reasoning_summary_text.done": {
                // 单个内容块完成，不发送 finish_reason
                break;
            }

            case "response.completed":
            case "response.incomplete": {
                const response = data.response as any;
                const usage = response?.usage;

                // 发送 finish_reason
                const finishReason = eventType === "response.incomplete" || response?.status === "incomplete"
                    ? (response?.incomplete_details?.reason === "content_filter" ? "content_filter" : "length")
                    : (this.hasToolCalls ? "tool_calls" : "stop");
                out.push({
                    data: JSON.stringify({
                        id: this.getChatId(),
                        object: "chat.completion.chunk",
                        created: this.getStreamCreated(),
                        model: this.requestModel,
                        choices: [{
                            index: 0,
                            delta: {},
                            finish_reason: finishReason,
                        }],
                    }),
                });

                // 发送 usage（单独的 chunk）
                if (usage) {
                    const inputTokens = usage.input_tokens || 0;
                    const outputTokens = usage.output_tokens || 0;
                    const totalTokens = usage.total_tokens || (inputTokens + outputTokens);
                    const cachedTokens = usage.input_tokens_details?.cached_tokens;
                    const reasoningTokens = usage.output_tokens_details?.reasoning_tokens;

                    const usageData: any = {
                        prompt_tokens: inputTokens,
                        completion_tokens: outputTokens,
                        total_tokens: totalTokens,
                    };

                    if (cachedTokens !== undefined) {
                        usageData.prompt_tokens_details = { cached_tokens: cachedTokens };
                    }
                    if (reasoningTokens !== undefined) {
                        usageData.completion_tokens_details = { reasoning_tokens: reasoningTokens };
                    }

                    out.push({
                        data: JSON.stringify({
                            id: this.getChatId(),
                            object: "chat.completion.chunk",
                            created: this.getStreamCreated(),
                            model: this.requestModel,
                            choices: [],
                            usage: usageData,
                        }),
                    });
                }

                // reset state
                this.hasToolCalls = false;
                this.toolChatIndexByKey.clear();
                this.nextToolChatIndex = 0;
                this.lastToolChatIndex = null;
                this.isFirstChunk = true;
                // OpenAI 客户端的终止标记：Responses 上游用 response.completed 收尾，不带 [DONE]
                out.push({ data: "[DONE]" });
                break;
            }

            case "error": {
                out.push({
                    data: rawDataStr,
                    event: "error",
                });
                break;
            }
        }

        return out;
    }

    private getStreamCreated(): number {
        return this.streamCreated ||= Math.floor(Date.now() / 1000);
    }

    // Responses 下标覆盖所有输出项；Chat 下标只数工具。两类事件共用 item id / output_index 映射。
    private resolveToolChatIndex(data: Record<string, unknown>, item?: { id?: string }): number {
        const itemId = item?.id ?? data.item_id;
        const keys: string[] = [];
        if (typeof itemId === "string") keys.push(`id:${itemId}`);
        if (typeof data.output_index === "number") keys.push(`output:${data.output_index}`);
        const existing = keys.map(key => this.toolChatIndexByKey.get(key)).find(index => index !== undefined);
        const index = existing ?? (keys.length === 0 ? this.lastToolChatIndex : null) ?? this.nextToolChatIndex++;
        for (const key of keys) this.toolChatIndexByKey.set(key, index);
        return this.lastToolChatIndex = index;
    }

    private getChatId(): string {
        const id = this.responseId;
        return id.startsWith("chatcmpl-") ? id : `chatcmpl-${id.replace("resp_", "")}`;
    }
}
