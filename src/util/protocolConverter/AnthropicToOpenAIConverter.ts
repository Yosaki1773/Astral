import protocolConverterUtil from "./protocolConverterUtil";
import { BaseConverter } from "./BaseConverter";
import type {
    AnthropicRequest,
    OpenAIRequest,
    AnthropicResponse,
    OpenAIResponse,
    OpenAIMessage,
    OpenAIContentPart,
    OpenAITool,
    AnthropicContentBlock,
    AnthropicSSEEvent,
    OpenAIChunk,
    ProtocolStreamEvent,
} from "./protocolTypes";
import {
    buildThinkingConfigFromAnthropic,
    thinkingConfigToOpenAI,
} from "./thinkingConfig";

const OPENAI_TO_ANTHROPIC_STOP_REASON: Record<string, string> = {
    stop: "end_turn",
    length: "max_tokens",
    tool_calls: "tool_use",
    content_filter: "end_turn",
};

interface ToolCallState {
    /** Chat 侧的工具序号（`delta.tool_calls[].index`），仅用于内部归并 */
    chatIndex: number;
    id: string;
    name: string;
    /** 已收到的完整参数串（按到达顺序拼接） */
    args: string;
    /** 其中已经以 input_json_delta 形式发给客户端的字符数（前缀长度） */
    emitted: number;
    /** 是否已发过 content_block_start */
    started: boolean;
    /** 是否已发过 content_block_stop（收口后不再发该块增量） */
    closed: boolean;
}

export class AnthropicToOpenAIConverter extends BaseConverter {
    private sentFirstChunk = false;
    private hasYieldedThinking = false;
    private blockOpen = false;
    private toolCalls = new Map<number, ToolCallState>();
    /** 工具的发现顺序 = 块输出顺序（Anthropic 要求块按 index 单调开通，不能乱序插队） */
    private toolOrder: number[] = [];
    /** 当前开着的块是哪个工具的 tool_use 块（null = 没开块 / 开的是 text|thinking 块） */
    private openToolChatIndex: number | null = null;
    /**
     * 最近一次落位的工具序号：部分上游续传帧既不带 `index` 也不带 `id`，只能沿用上一次的。
     */
    private lastToolChatIndex: number | null = null;
    private isFirstChunk = true;
    private pendingStopReason: string | null = null;
    /**
     * 累积的最终 usage(openai 可能把 usage 拆到多个 chunk,缓存在末尾的 usage-only chunk 才出现,
     * 因此只有等到 [DONE] 才能拿到完整 usage)。统一在 handleDoneEvent 时聚合并发出。
     */
    private pendingUsage: { inputTokens: number; outputTokens: number; cacheReadTokens: number } | null = null;

    /**
     * 累积一次 openai usage 到 pendingUsage,后到的 chunk 字段优先。
     * input_tokens 归一化为非缓存部分 = prompt_tokens - cached_tokens。
     */
    private accumulateUsage(chunk: OpenAIChunk): void {
        const usage = chunk.usage as (Record<string, unknown> & {
            prompt_tokens?: number;
            completion_tokens?: number;
            prompt_tokens_details?: { cached_tokens?: number };
        }) | undefined;
        if (!usage) return;

        const cachedTokens = usage.prompt_tokens_details?.cached_tokens;
        if (!this.pendingUsage) {
            this.pendingUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
        }
        if (usage.prompt_tokens !== undefined) {
            this.pendingUsage.inputTokens = Math.max(0, (usage.prompt_tokens || 0) - (cachedTokens || 0));
        }
        if (usage.completion_tokens !== undefined) {
            this.pendingUsage.outputTokens = usage.completion_tokens || 0;
        }
        if (cachedTokens !== undefined) {
            this.pendingUsage.cacheReadTokens = cachedTokens;
        }
    }



    public convertRequest(clientReq: AnthropicRequest): OpenAIRequest {
        const messages: OpenAIRequest["messages"] = [];

        if (clientReq.system) {
            let systemContent = "";
            if (typeof clientReq.system === "string") {
                systemContent = clientReq.system;
            } else if (Array.isArray(clientReq.system)) {
                systemContent = clientReq.system.map((s) => s.text).join("\n\n");
            }
            messages.push({ role: "system", content: systemContent });
        }

        for (const msg of clientReq.messages) {
            if (msg.role === "user") {
                if (typeof msg.content === "string") {
                    messages.push({ role: "user", content: msg.content });
                } else if (Array.isArray(msg.content)) {
                    const toolResults = msg.content.filter((b) => b.type === "tool_result");
                    const normalBlocks = msg.content.filter((b) => b.type !== "tool_result");

                    // tool 消息保持文本；图片集中放到全部工具结果之后，避免打断 tool_calls 的结果序列。
                    const toolImages: OpenAIContentPart[] = [];
                    for (const tr of toolResults) {
                        const blocks = typeof tr.content === "string" ? [] : tr.content ?? [];
                        messages.push({
                            role: "tool",
                            tool_call_id: tr.tool_use_id,
                            content: typeof tr.content === "string" ? tr.content : blocks.filter(block => block.type === "text").map(block => block.text || "").join("\n"),
                        });
                        for (const block of blocks) {
                            if (block.type === "image") {
                                toolImages.push({ type: "image_url", image_url: { url: protocolConverterUtil.anthropicImageSourceToUrl(block.source) } });
                            }
                        }
                    }

                    if (normalBlocks.length > 0 || toolImages.length > 0) {
                        messages.push({ role: "user", content: this.convertUserContent(normalBlocks, toolImages) });
                    }
                }
            } else if (msg.role === "assistant") {
                if (typeof msg.content === "string") {
                    messages.push({ role: "assistant", content: msg.content });
                } else if (Array.isArray(msg.content)) {
                    const textBlocks = msg.content.filter((b) => b.type === "text");
                    const thinkingBlocks = msg.content.filter((b) => b.type === "thinking");
                    const toolUseBlocks = msg.content.filter((b) => b.type === "tool_use");

                    const combinedText = textBlocks
                        .map((b) => b.text)
                        .join("\n");

                    const reasoningText = thinkingBlocks
                        .map((b) => b.thinking)
                        .join("\n");

                    const assistantMsg: OpenAIMessage = {
                        role: "assistant",
                        content: combinedText || null,
                    };
                    
                    if (thinkingBlocks.length > 0) {
                        assistantMsg.reasoning_content = reasoningText;
                    }

                    if (toolUseBlocks.length > 0) {
                        assistantMsg.tool_calls = toolUseBlocks.map((tu) => ({
                            id: tu.id || `call_${Date.now()}`,
                            type: "function",
                            function: {
                                name: tu.name || "",
                                arguments: JSON.stringify(tu.input || {}),
                            },
                        }));
                    }
                    messages.push(assistantMsg);
                }
            }
        }

        const openaiTools: OpenAITool[] | undefined = clientReq.tools?.map((tool) => ({
            type: "function",
            function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.input_schema,
            },
        }));

        let openaiToolChoice: OpenAIRequest["tool_choice"] = undefined;
        if (clientReq.tool_choice) {
            switch (clientReq.tool_choice.type) {
                case "auto":
                    openaiToolChoice = "auto";
                    break;
                case "any":
                    openaiToolChoice = "required";
                    break;
                case "tool":
                    openaiToolChoice = {
                        type: "function",
                        function: { name: clientReq.tool_choice.name || "" },
                    };
                    break;
            }
        }

        const openaiReq: OpenAIRequest = {
            model: clientReq.model,
            messages,
            max_tokens: clientReq.max_tokens,
            stream: clientReq.stream,
            temperature: clientReq.temperature,
            top_p: clientReq.top_p,
            stop: clientReq.stop_sequences,
        };

        if (openaiTools) {
            openaiReq.tools = openaiTools;
        }
        if (openaiToolChoice) {
            openaiReq.tool_choice = openaiToolChoice;
        }
        const reasoningEffort = thinkingConfigToOpenAI(
            buildThinkingConfigFromAnthropic(clientReq.thinking, clientReq.output_config),
        );
        if (reasoningEffort) {
            openaiReq.reasoning_effort = reasoningEffort;
        }

        return openaiReq;
    }


    private convertUserContent(blocks: AnthropicContentBlock[], extraImages: OpenAIContentPart[]): string | OpenAIContentPart[] {
        if (extraImages.length === 0 && !blocks.some(block => block.type === "image")) {
            return blocks.map(block => block.text || "").join("\n");
        }
        const parts: OpenAIContentPart[] = [];
        for (const block of blocks) {
            if (block.type === "text" && block.text) {
                parts.push({ type: "text", text: block.text });
            } else if (block.type === "image") {
                parts.push({ type: "image_url", image_url: { url: protocolConverterUtil.anthropicImageSourceToUrl(block.source) } });
            }
        }
        return [...parts, ...extraImages];
    }


    public convertResponse(upstreamRes: OpenAIResponse, requestId?: string): AnthropicResponse {
        const message = upstreamRes.choices[0]?.message;
        const contentBlocks: AnthropicContentBlock[] = [];

        if (message?.reasoning_content) {
            contentBlocks.push({
                type: "thinking",
                thinking: message.reasoning_content,
            });
        }

        if (message?.content) {
            contentBlocks.push({ type: "text", text: message.content });
        }

        if (message?.tool_calls) {
            for (const tc of message.tool_calls) {
                let inputObj: Record<string, unknown> = {};
                try {
                    inputObj = JSON.parse(tc.function.arguments);
                } catch {
                    inputObj = { raw: tc.function.arguments };
                }
                contentBlocks.push({
                    type: "tool_use",
                    id: tc.id,
                    name: tc.function.name,
                    input: inputObj,
                });
            }
        }

        if (contentBlocks.length === 0) {
            contentBlocks.push({ type: "text", text: "" });
        }

        const stopReason = OPENAI_TO_ANTHROPIC_STOP_REASON[upstreamRes.choices[0]?.finish_reason || "stop"] || "end_turn";
        const finalId = requestId || upstreamRes.id;

        return {
            id: finalId.startsWith("msg_") ? finalId : `msg_${finalId.replace("chatcmpl-", "")}`,
            type: "message",
            role: "assistant",
            content: contentBlocks,
            model: upstreamRes.model,
            stop_reason: stopReason as AnthropicResponse["stop_reason"],
            usage: {
                input_tokens: upstreamRes.usage?.prompt_tokens || 0,
                output_tokens: upstreamRes.usage?.completion_tokens || 0,
            },
        };
    }


    public override onUpstreamEnd(): ProtocolStreamEvent[] {
        // 上游给过 finish_reason（stop_reason 已暂存）却没见 [DONE]：补齐 message_delta + message_stop。
        // 上游真发过 [DONE] 时 handleDoneEvent 已把 pendingStopReason 清空，这里返回空、不重复补发。
        return this.pendingStopReason !== null ? this.handleDoneEvent() : [];
    }


    protected override handleDoneEvent(): ProtocolStreamEvent[] {
        // [DONE] 是上游 openai 流的明确收尾标记,此时所有 usage chunk(含缓存在内的
        // 尾随 usage-only chunk)一定都已到达,统一在这里聚合发出最终的
        // message_delta(携带累积的 usage)+ message_stop。
        const pending = this.pendingUsage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
        const usage = {
            input_tokens: pending.inputTokens,
            output_tokens: pending.outputTokens,
            ...(pending.cacheReadTokens ? { cache_read_input_tokens: pending.cacheReadTokens } : {}),
        };
        const stopReason = this.pendingStopReason ?? "end_turn";
        const events: AnthropicSSEEvent[] = [];

        // 上游可能不给 finish_reason 就直接 [DONE]（兼容上游确实这么干）：此时块还开着，
        // 规范流程要求 message_delta / message_stop 之前所有块都已 content_block_stop。
        this.flushToolBlocks(events);
        if (this.blockOpen) {
            events.push({
                event: "content_block_stop",
                data: JSON.stringify({
                    type: "content_block_stop",
                    index: this.contentBlockIndex,
                }),
            });
            this.blockOpen = false;
        }

        events.push(
            {
                event: "message_delta",
                data: JSON.stringify({
                    type: "message_delta",
                    delta: { stop_reason: stopReason, stop_sequence: null },
                    usage,
                }),
            },
            {
                event: "message_stop",
                data: JSON.stringify({ type: "message_stop" }),
            },
        );
        this.pendingStopReason = null;
        return events;
    }


    // ─── 块生命周期工具方法（text / thinking / tool_use 共用一套开合规则） ───

    /** 收口当前打开的块（若有），块 index 顺延；顺带清掉 text/thinking 的「已开过」标记。 */
    private closeCurrentBlock(events: AnthropicSSEEvent[]): void {
        if (!this.blockOpen) return;
        events.push({
            event: "content_block_stop",
            data: JSON.stringify({
                type: "content_block_stop",
                index: this.contentBlockIndex,
            }),
        });
        if (this.openToolChatIndex !== null) {
            const tool = this.toolCalls.get(this.openToolChatIndex);
            if (tool) tool.closed = true;
            this.openToolChatIndex = null;
        }
        this.blockOpen = false;
        this.sentFirstChunk = false;
        this.hasYieldedThinking = false;
        this.contentBlockIndex++;
    }

    /** 开一个非工具块（text / thinking）。调用前由 closeCurrentBlock 保证没有别的块开着。 */
    private openPlainBlock(events: AnthropicSSEEvent[], contentBlock: Record<string, unknown>): void {
        this.closeCurrentBlock(events);
        events.push({
            event: "content_block_start",
            data: JSON.stringify({
                type: "content_block_start",
                index: this.contentBlockIndex,
                content_block: contentBlock,
            }),
        });
        this.blockOpen = true;
    }

    /** 把某个工具尚未发送的参数片段一次性发完（input_json_delta 允许任意切分，包含整串）。 */
    private emitToolArgs(events: AnthropicSSEEvent[], tool: ToolCallState): void {
        const pending = tool.args.slice(tool.emitted);
        if (!pending) return;
        events.push({
            event: "content_block_delta",
            data: JSON.stringify({
                type: "content_block_delta",
                index: this.contentBlockIndex,
                delta: { type: "input_json_delta", partial_json: pending },
            }),
        });
        tool.emitted = tool.args.length;
    }

    /** 开某个工具的 tool_use 块（调用前由 closeCurrentBlock 保证没有别的块开着）。 */
    private openToolBlock(events: AnthropicSSEEvent[], tool: ToolCallState): void {
        this.closeCurrentBlock(events);
        events.push({
            event: "content_block_start",
            data: JSON.stringify({
                type: "content_block_start",
                index: this.contentBlockIndex,
                content_block: {
                    type: "tool_use",
                    id: tool.id,
                    name: tool.name,
                    input: {},
                },
            }),
        });
        tool.started = true;
        this.blockOpen = true;
        this.openToolChatIndex = tool.chatIndex;
    }

    /** 该工具是否是「按块顺序该轮到的下一个」（排在它前面的工具都已收口）。 */
    private isNextToolToStart(tool: ToolCallState): boolean {
        for (const chatIndex of this.toolOrder) {
            if (chatIndex === tool.chatIndex) return true;
            const earlier = this.toolCalls.get(chatIndex);
            if (earlier && !earlier.closed) return false;
        }
        return false;
    }

    /**
     * 把还没收口的工具块按顺序补齐并收口。
     *
     * Chat 上游在并行工具时会交错下发参数，而 Anthropic 客户端按块 index 反查、
     * 要求块「开 → 增量 → 收」严格排队，所以交错片段先攒在各自工具的 args 里，
     * 等这一轮的轮次到了再顺序吐出去（见 PC-003-A）。
     */
    private flushToolBlocks(events: AnthropicSSEEvent[]): void {
        for (const chatIndex of this.toolOrder) {
            const tool = this.toolCalls.get(chatIndex);
            if (!tool || tool.closed) continue;
            if (this.openToolChatIndex === tool.chatIndex) {
                // 已开着的块：把剩余参数补发完再收口
                this.emitToolArgs(events, tool);
                this.closeCurrentBlock(events);
            } else {
                // 还没开块：开块 → 一次性补发全部参数 → 收口
                this.openToolBlock(events, tool);
                this.emitToolArgs(events, tool);
                this.closeCurrentBlock(events);
            }
        }
    }

    /**
     * 把一条 tool_call 增量归并到它的 Chat 工具序号上。
     *
     * 优先用 `index`（并行工具时它是唯一的稳定标识）；退化顺序：`id` 反查 → 上一次落位的序号。
     */
    private resolveToolChatIndex(tc: NonNullable<OpenAIChunk["choices"][number]["delta"]["tool_calls"]>[number]): number {
        if (typeof tc.index === "number") {
            this.lastToolChatIndex = tc.index;
            return tc.index;
        }
        if (tc.id) {
            for (const [chatIndex, tool] of this.toolCalls) {
                if (tool.id === tc.id) {
                    this.lastToolChatIndex = chatIndex;
                    return chatIndex;
                }
            }
        }
        const fallback = this.lastToolChatIndex ?? 0;
        this.lastToolChatIndex = fallback;
        return fallback;
    }

    protected doConvertStreamEvent(data: Record<string, unknown>, rawDataStr: string): ProtocolStreamEvent[] {
        if (data.error || data.type === "error") {
            return [{ data: rawDataStr, event: "error" }];
        }

        const events: AnthropicSSEEvent[] = [];
        const chunk = data as unknown as OpenAIChunk;

        if (this.isFirstChunk) {
            this.isFirstChunk = false;
            if (chunk.model) this.updateModel(chunk.model);
            if (chunk.id) {
                this.updateResponseId(chunk.id.startsWith("msg_") ? chunk.id : `msg_${chunk.id.replace("chatcmpl-", "")}`);
            }

            events.push({
                event: "message_start",
                data: JSON.stringify({
                    type: "message_start",
                    message: {
                        id: this.responseId,
                        type: "message",
                        role: "assistant",
                        model: this.requestModel,
                        content: [],
                        stop_reason: null,
                        stop_sequence: null,
                        usage: { input_tokens: 0, output_tokens: 0 },
                    },
                }),
            });
        }

        if (chunk.choices && chunk.choices.length > 0) {
            const delta = chunk.choices[0].delta;

            if (delta?.reasoning_content) {
                if (!this.hasYieldedThinking) {
                    // 工具块还开着时必须先按顺序把工具块补齐收口，才能开 thinking 块
                    this.flushToolBlocks(events);
                    this.openPlainBlock(events, { type: "thinking", thinking: "" });
                    this.hasYieldedThinking = true;
                }
                events.push({
                    event: "content_block_delta",
                    data: JSON.stringify({
                        type: "content_block_delta",
                        index: this.contentBlockIndex,
                        delta: { type: "thinking_delta", thinking: delta.reasoning_content },
                    }),
                });
            }

            if (delta?.content) {
                if (!this.sentFirstChunk) {
                    this.flushToolBlocks(events);
                    this.openPlainBlock(events, { type: "text", text: "" });
                    this.sentFirstChunk = true;
                }

                events.push({
                    event: "content_block_delta",
                    data: JSON.stringify({
                        type: "content_block_delta",
                        index: this.contentBlockIndex,
                        delta: { type: "text_delta", text: delta.content },
                    }),
                });
            }

            if (delta?.tool_calls && delta.tool_calls.length > 0) {
                for (const tc of delta.tool_calls) {
                    const chatIndex = this.resolveToolChatIndex(tc);
                    let tool = this.toolCalls.get(chatIndex);

                    if (!tool) {
                        // 首次见到这个工具：登记它，块 index 在真正开通时才按 toolOrder 顺序分配
                        tool = {
                            chatIndex,
                            id: tc.id || `call_${chatIndex}`,
                            name: tc.function?.name || "",
                            args: "",
                            emitted: 0,
                            started: false,
                            closed: false,
                        };
                        this.toolCalls.set(chatIndex, tool);
                        this.toolOrder.push(chatIndex);
                    } else {
                        // 续传帧：有的上游只在首帧给 id/name，缺了就补上
                        if (!tool.id && tc.id) tool.id = tc.id;
                        if (!tool.name && tc.function?.name) tool.name = tc.function.name;
                    }

                    const argChunk = tc.function?.arguments || "";
                    if (argChunk) tool.args += argChunk;

                    if (this.openToolChatIndex === chatIndex) {
                        // 当前开着的正是它的块：参数可以立刻增量下发
                        this.emitToolArgs(events, tool);
                    } else if (!tool.started && this.openToolChatIndex === null && this.isNextToolToStart(tool)) {
                        // 没开工具块（可能开着 text/thinking）且按顺序轮到它：开块并发参数
                        this.openToolBlock(events, tool);
                        this.emitToolArgs(events, tool);
                    }
                    // 其余情况（上一个工具块还没收口）：参数先攒在 tool.args 里，
                    // 等 flushToolBlocks 按顺序吐出去，避免交错片段写进别的工具的块
                }
            }

            if (chunk.choices[0].finish_reason) {
                this.flushToolBlocks(events);
                if (this.blockOpen) {
                    events.push({
                        event: "content_block_stop",
                        data: JSON.stringify({
                            type: "content_block_stop",
                            index: this.contentBlockIndex,
                        }),
                    });
                    this.blockOpen = false;
                    this.contentBlockIndex++;
                }

                const stopReason = OPENAI_TO_ANTHROPIC_STOP_REASON[chunk.choices[0].finish_reason] || "end_turn";

                // 只记录 stop_reason; message_delta/message_stop 统一在
                // [DONE] 时聚合发出(避免像 deepseek 那样把最终 usage、缓存拆到
                // finish_reason 之后的 choices:[] 尾随 chunk 时被过早发出的 message_stop 丢掉)
                this.pendingStopReason = stopReason;
            }
        }

        // 任何 chunk 携带 usage（含与 finish_reason 同帧或尾随 choices=[]）都累积原始字段
        if (chunk.usage) {
            this.accumulateUsage(chunk);
        }

        return events;
    }
}
