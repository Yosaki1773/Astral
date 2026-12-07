import { describe, expect, it, vi } from "vitest";
import { ApiFormat } from "../../../src/constants";
import configService from "../../../src/service/configService";
import responseHandlerService from "../../../src/service/responseHandlerService";


function createControlledStream() {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
        start(c) {
            controller = c;
        },
        cancel() {
            cancelled = true;
        },
    });
    const response = new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
    });
    return {
        response,
        push(text: string) {
            controller.enqueue(encoder.encode(text));
        },
        close() {
            controller.close();
        },
        isCancelled() {
            return cancelled;
        },
    };
}


async function flushMicrotasks(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 20));
}


describe("responseHandlerService.probeUpstreamStream", () => {
    it("waits past Anthropic handshake/ping/empty block start frames until substantive output or abort", async () => {
        vi.spyOn(configService, "getNumber").mockResolvedValue(0);
        const upstream = createControlledStream();
        const abort = new AbortController();
        let settled = false;

        const probing = responseHandlerService.probeUpstreamStream(
            upstream.response,
            ApiFormat.ANTHROPIC,
            ApiFormat.ANTHROPIC,
            null,
            abort.signal,
            1,
        ).then(result => {
            settled = true;
            return result;
        });

        upstream.push('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","role":"assistant","content":[]}}\n\n');
        upstream.push('event: ping\ndata: {"type":"ping"}\n\n');
        upstream.push('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
        await flushMicrotasks();

        expect(settled).toBe(false);

        upstream.push('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n');
        const prelude = await probing;

        expect(prelude.frames).toHaveLength(4);
        expect(prelude.errorCode).toBeNull();
        prelude.discard();
    });


    it("allows aborting and detects retryable error after Anthropic message_start", async () => {
        vi.spyOn(configService, "getNumber").mockResolvedValue(0);

        const abortable = createControlledStream();
        const abort = new AbortController();
        const probingAbort = responseHandlerService.probeUpstreamStream(
            abortable.response,
            ApiFormat.ANTHROPIC,
            ApiFormat.ANTHROPIC,
            null,
            abort.signal,
            1,
        );
        abortable.push('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_2","role":"assistant","content":[]}}\n\n');
        await flushMicrotasks();

        abort.abort(new Error("cancelled by admin"));
        await expect(probingAbort).rejects.toThrow("cancelled by admin");
        expect(abortable.isCancelled()).toBe(true);

        const errored = createControlledStream();
        const probingErr = responseHandlerService.probeUpstreamStream(
            errored.response,
            ApiFormat.ANTHROPIC,
            ApiFormat.ANTHROPIC,
            null,
            new AbortController().signal,
            1,
        );
        errored.push('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_3","role":"assistant","content":[]}}\n\n');
        errored.push('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"overloaded"}}\n\n');
        const prelude = await probingErr;

        expect(prelude.accumulator.isErrored()).toBe(true);
        expect(prelude.errorCode).toBe("overloaded_error");
        prelude.discard();
    });


    it("waits past OpenAI Chat empty role/choices prelude frames until substantive delta arrives", async () => {
        vi.spyOn(configService, "getNumber").mockResolvedValue(0);
        const upstream = createControlledStream();
        const abort = new AbortController();
        let settled = false;

        const probing = responseHandlerService.probeUpstreamStream(
            upstream.response,
            ApiFormat.OPENAI,
            ApiFormat.OPENAI,
            null,
            abort.signal,
            1,
        ).then(result => {
            settled = true;
            return result;
        });

        upstream.push('data: {"id":"chatcmpl-1","choices":[]}\n\n');
        upstream.push('data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n');
        await flushMicrotasks();

        expect(settled).toBe(false);

        upstream.push('data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}\n\n');
        const prelude = await probing;

        expect(prelude.frames).toHaveLength(3);
        expect(prelude.errorCode).toBeNull();
        prelude.discard();
    });


    it("waits past OpenAI Responses empty item/part container frames until substantive delta arrives", async () => {
        vi.spyOn(configService, "getNumber").mockResolvedValue(0);
        const upstream = createControlledStream();
        const abort = new AbortController();
        let settled = false;

        const probing = responseHandlerService.probeUpstreamStream(
            upstream.response,
            ApiFormat.RESPONSES,
            ApiFormat.RESPONSES,
            null,
            abort.signal,
            1,
        ).then(result => {
            settled = true;
            return result;
        });

        upstream.push('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1"}}\n\n');
        upstream.push('event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"message","role":"assistant","content":[]}}\n\n');
        upstream.push('event: response.content_part.added\ndata: {"type":"response.content_part.added","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}}\n\n');
        await flushMicrotasks();

        expect(settled).toBe(false);

        upstream.push('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"world"}\n\n');
        const prelude = await probing;

        expect(prelude.frames).toHaveLength(4);
        expect(prelude.errorCode).toBeNull();
        prelude.discard();
    });
});
