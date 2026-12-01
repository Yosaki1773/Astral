import { describe, it, expect } from "vitest";
import { ApiFormat } from "../../../src/constants";
import { ConverterFactory } from "../../../src/util/protocolConverter/ConverterFactory";
import { ResponsesAccumulator } from "../../../src/util/accumulator/responsesAccumulator";
import type { AnthropicResponse, OpenAIChunk } from "../../../src/util/protocolConverter/protocolTypes";
import type { ResponsesNonStreamResponse } from "../../../src/util/protocolConverter/responsesTypes";

describe("Ported Responses stream fixes", () => {
    describe("PC-002: Termination status, incomplete handling, and trailing usage", () => {
        it("Responses -> Chat should map response.incomplete to length/content_filter and [DONE]", () => {
            const converter = ConverterFactory.create(ApiFormat.OPENAI, ApiFormat.RESPONSES, "gpt-4o")!;
            const events = [
                ...converter.convertStreamEvent(JSON.stringify({
                    type: "response.created",
                    response: { id: "resp_1", model: "gpt-4o", status: "in_progress", output: [] },
                })),
                ...converter.convertStreamEvent(JSON.stringify({
                    type: "response.output_text.delta",
                    delta: "partial",
                })),
                ...converter.convertStreamEvent(JSON.stringify({
                    type: "response.incomplete",
                    response: {
                        id: "resp_1",
                        status: "incomplete",
                        incomplete_details: { reason: "max_output_tokens" },
                        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
                    },
                })),
            ];
            const finishChunk = JSON.parse(events[2].data) as OpenAIChunk;
            expect(finishChunk.choices[0].finish_reason).toBe("length");
            expect(events[events.length - 1].data).toBe("[DONE]");
        });

        it("Chat -> Responses should not prematurely complete on mid-stream usage and should map length to response.incomplete", () => {
            const converter = ConverterFactory.create(ApiFormat.RESPONSES, ApiFormat.OPENAI, "gpt-4o")!;
            const mid = converter.convertStreamEvent(JSON.stringify({
                id: "chatcmpl-1",
                object: "chat.completion.chunk",
                created: 1,
                model: "gpt-4o",
                choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
                usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
            }));
            expect(mid.some((e) => JSON.parse(e.data).type === "response.completed")).toBe(false);

            const more = converter.convertStreamEvent(JSON.stringify({
                id: "chatcmpl-1",
                object: "chat.completion.chunk",
                created: 1,
                model: "gpt-4o",
                choices: [{ index: 0, delta: { content: " there" }, finish_reason: "length" }],
            }));
            // Should NOT emit another response.created
            expect(more.some((e) => JSON.parse(e.data).type === "response.created")).toBe(false);

            const end = converter.onUpstreamEnd();
            const incompleteEv = end.map((e) => JSON.parse(e.data)).find((d) => d.type === "response.incomplete");
            expect(incompleteEv).toBeDefined();
            expect(incompleteEv.response.status).toBe("incomplete");
            expect(incompleteEv.response.incomplete_details).toEqual({ reason: "max_output_tokens" });
            // Idempotent on second call
            expect(converter.onUpstreamEnd()).toEqual([]);
        });

        it("ResponsesAccumulator should mark response.incomplete as completed stream with incomplete status", () => {
            const acc = new ResponsesAccumulator();
            acc.addEvent({
                data: JSON.stringify({
                    type: "response.incomplete",
                    response: {
                        id: "resp_1",
                        status: "incomplete",
                        incomplete_details: { reason: "max_output_tokens" },
                        output: [{ type: "message", id: "msg_1", role: "assistant", status: "incomplete", content: [{ type: "output_text", text: "cut" }] }],
                        usage: { input_tokens: 100, output_tokens: 5 },
                    },
                }),
            });
            expect(acc.isCompleted()).toBe(true);
            expect(acc.getResponse().status).toBe("incomplete");
            expect(acc.getResponse().incomplete_details).toEqual({ reason: "max_output_tokens" });
            expect(acc.getUsage()).toEqual({ prompt_tokens: 100, completion_tokens: 5, cache_read_tokens: null });
        });

        it("Anthropic <-> Responses should preserve max_tokens <-> incomplete in stream and non-stream", () => {
            const r2a = ConverterFactory.create(ApiFormat.RESPONSES, ApiFormat.ANTHROPIC, "claude-3-7-sonnet")!;
            const nonStreamResp = r2a.convertResponse({
                id: "msg_1",
                type: "message",
                role: "assistant",
                model: "claude-3-7-sonnet",
                content: [{ type: "text", text: "cut" }],
                stop_reason: "max_tokens",
                usage: { input_tokens: 10, output_tokens: 5 },
            }) as ResponsesNonStreamResponse;
            expect(nonStreamResp.status).toBe("incomplete");
            expect(nonStreamResp.incomplete_details).toEqual({ reason: "max_output_tokens" });

            const a2r = ConverterFactory.create(ApiFormat.ANTHROPIC, ApiFormat.RESPONSES, "gpt-4o")!;
            const nonStreamAnthropic = a2r.convertResponse({
                id: "resp_1",
                object: "response",
                created_at: 1,
                model: "gpt-4o",
                status: "incomplete",
                incomplete_details: { reason: "max_output_tokens" },
                output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "cut" }] }],
                usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            }) as AnthropicResponse;
            expect(nonStreamAnthropic.stop_reason).toBe("max_tokens");
        });
    });

    describe("PC-003, PC-006, PC-010: Ordered output items, accumulator state, and ID/model consistency", () => {
        it("PC-003: Responses -> Anthropic interleaved tool_calls should route deltas to their own block indices", () => {
            const converter = ConverterFactory.create(ApiFormat.ANTHROPIC, ApiFormat.RESPONSES, "gpt-4o")!;
            const events = [
                ...converter.convertStreamEvent(JSON.stringify({
                    type: "response.output_item.added",
                    output_index: 0,
                    item: { type: "function_call", id: "fc_a", call_id: "call_a", name: "toolA" },
                })),
                ...converter.convertStreamEvent(JSON.stringify({
                    type: "response.output_item.added",
                    output_index: 1,
                    item: { type: "function_call", id: "fc_b", call_id: "call_b", name: "toolB" },
                })),
                ...converter.convertStreamEvent(JSON.stringify({
                    type: "response.function_call_arguments.delta",
                    output_index: 0,
                    item_id: "fc_a",
                    delta: "{\"a\":1}",
                })),
            ];
            const deltaEv = events.find((e) => e.event === "content_block_delta");
            expect(JSON.parse(deltaEv!.data).index).toBe(0);
        });

        it("PC-003 & PC-006: Anthropic -> Responses should keep output_index consistent and include reasoning in completed output", () => {
            const converter = ConverterFactory.create(ApiFormat.RESPONSES, ApiFormat.ANTHROPIC, "claude-3-7-sonnet")!;
            const events = [
                ...converter.convertStreamEvent(JSON.stringify({
                    type: "message_start",
                    message: { id: "msg_1", model: "claude-3-7-sonnet", usage: { input_tokens: 10, output_tokens: 0 } },
                })),
                ...converter.convertStreamEvent(JSON.stringify({
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "thinking", thinking: "" },
                })),
                ...converter.convertStreamEvent(JSON.stringify({
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "thinking_delta", thinking: "hmm" },
                })),
                ...converter.convertStreamEvent(JSON.stringify({
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "signature_delta", signature: "sig_real" },
                })),
                ...converter.convertStreamEvent(JSON.stringify({ type: "content_block_stop", index: 0 })),
                ...converter.convertStreamEvent(JSON.stringify({
                    type: "content_block_start",
                    index: 1,
                    content_block: { type: "text", text: "" },
                })),
                ...converter.convertStreamEvent(JSON.stringify({
                    type: "content_block_delta",
                    index: 1,
                    delta: { type: "text_delta", text: "answer" },
                })),
                ...converter.convertStreamEvent(JSON.stringify({ type: "content_block_stop", index: 1 })),
                ...converter.convertStreamEvent(JSON.stringify({ type: "message_stop" })),
            ];

            const parsed = events.map((e) => JSON.parse(e.data));
            const textDelta = parsed.find((d) => d.type === "response.output_text.delta");
            const textDone = parsed.find((d) => d.type === "response.output_text.done");
            expect(textDelta.output_index).toBe(1);
            expect(textDone.output_index).toBe(1);

            const completed = parsed.find((d) => d.type === "response.completed");
            expect(completed.response.output).toHaveLength(2);
            expect(completed.response.output[0].type).toBe("reasoning");
            expect(completed.response.output[0].summary).toEqual([{ type: "summary_text", text: "hmm" }]);
            expect(completed.response.output[1].type).toBe("message");
        });

        it("PC-003: Chat -> Responses mixed reasoning + content + tool_calls should have distinct output_index", () => {
            const converter = ConverterFactory.create(ApiFormat.RESPONSES, ApiFormat.OPENAI, "gpt-4o")!;
            const events = [
                ...converter.convertStreamEvent(JSON.stringify({
                    id: "chatcmpl-1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "gpt-4o",
                    choices: [{
                        index: 0,
                        delta: {
                            role: "assistant",
                            reasoning_content: "think",
                            content: "say",
                            tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "fn", arguments: "{}" } }],
                        },
                        finish_reason: "stop",
                    }],
                })),
                ...converter.convertStreamEvent("[DONE]"),
            ];
            const added = events.map((e) => JSON.parse(e.data)).filter((d) => d.type === "response.output_item.added");
            expect(added.map((a) => [a.item.type, a.output_index])).toEqual([
                ["reasoning", 0],
                ["message", 1],
                ["function_call", 2],
            ]);
        });

        it("PC-006: ResponsesAccumulator should accumulate reasoning and function_call fields and guard getText()", () => {
            const acc = new ResponsesAccumulator();
            acc.addEvent({
                data: JSON.stringify({
                    type: "response.output_item.added",
                    output_index: 0,
                    item: { type: "reasoning", id: "rs_1" },
                }),
            });
            acc.addEvent({
                data: JSON.stringify({
                    type: "response.reasoning_summary_text.delta",
                    output_index: 0,
                    summary_index: 0,
                    delta: "step 1",
                }),
            });
            acc.addEvent({
                data: JSON.stringify({
                    type: "response.output_item.done",
                    output_index: 1,
                    item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "test", arguments: "{\"a\":1}" },
                }),
            });

            expect(acc.getText()).toBe("");
            const resp = acc.getResponse();
            expect(resp.output[0].summary).toEqual([{ type: "summary_text", text: "step 1" }]);
            expect(resp.output[1]).toMatchObject({
                id: "fc_1",
                type: "function_call",
                call_id: "call_1",
                name: "test",
                arguments: "{\"a\":1}",
            });
        });

        it("PC-010: Responses -> Chat should persist upstream id/model across chunks & Anthropic -> Responses should assign unique item IDs", () => {
            const r2o = ConverterFactory.create(ApiFormat.OPENAI, ApiFormat.RESPONSES, "requested_model")!;
            const c1 = JSON.parse(r2o.convertStreamEvent(JSON.stringify({
                type: "response.created",
                response: { id: "resp_upstream", model: "actual_model" },
            }))[0].data);
            const c2 = JSON.parse(r2o.convertStreamEvent(JSON.stringify({
                type: "response.output_text.delta",
                delta: "hi",
            }))[0].data);
            expect(c1.id).toBe("chatcmpl-upstream");
            expect(c1.model).toBe("actual_model");
            expect(c2.id).toBe("chatcmpl-upstream");
            expect(c2.model).toBe("actual_model");

            const r2a = ConverterFactory.create(ApiFormat.RESPONSES, ApiFormat.ANTHROPIC, "claude-3-7-sonnet")!;
            const resp = r2a.convertResponse({
                id: "msg_1",
                type: "message",
                role: "assistant",
                model: "claude-3-7-sonnet",
                content: [
                    { type: "thinking", thinking: "t1", signature: "s1" },
                    { type: "thinking", thinking: "t2", signature: "s2" },
                    { type: "text", text: "a" },
                    { type: "text", text: "b" },
                ],
                stop_reason: "end_turn",
                usage: { input_tokens: 1, output_tokens: 1 },
            }) as ResponsesNonStreamResponse;
            const ids = resp.output.map((o) => o.id);
            expect(new Set(ids).size).toBe(4);
        });
    });

});
