import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import responseHandlerService from "../../src/service/responseHandlerService";
import recordService from "../../src/service/recordService";
import { ApiFormat, FailedCode, SgRecordStatus } from "../../src/constants";
import type { SgRecord } from "../../src/model/sgRecord";
import type { SgModel } from "../../src/model/sgModel";
import type { SgUser } from "../../src/model/sgUser";

vi.mock("../../src/service/recordService", () => ({ default: {
    updateResponsePayload: vi.fn(), update: vi.fn(), markFailed: vi.fn(),
} }));
vi.mock("../../src/service/configService", () => ({ default: { getNumber: vi.fn(async () => 10000) } }));
vi.mock("../../src/service/streamLogService", () => ({ default: { prepareStreamLog: vi.fn(async () => null), appendStreamLog: vi.fn() } }));
vi.mock("../../src/service/requestActivityService", () => ({ default: { append: vi.fn(async () => {}) } }));
vi.mock("../../src/service/userService", () => ({ default: { deductBalance: vi.fn() } }));
vi.mock("../../src/util/protocol/usageUtil", () => ({ default: { normalizeUsage: vi.fn(() => null), serializeStoredUsage: vi.fn(() => null) } }));

function event(content: string, finish = false): Uint8Array {
    return new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finish ? "stop" : null }] })}\n\n${finish ? "data: [DONE]\n\n" : ""}`);
}

async function startStream() {
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { upstream = controller; } });
    upstream.enqueue(event("first"));
    const app = new Hono();
    app.get("/stream", c => responseHandlerService.handleStreamResponse(c, new Response(body),
        { id: 1, created_at: new Date() } as SgRecord, {} as SgModel, { type: "root" } as SgUser, ApiFormat.OPENAI));
    const response = await app.request("/stream");
    const text = response.text();
    return { upstream, text };
}


describe("upstream response boundaries", () => {
    function respond(upstream: Response) {
        const app = new Hono();
        app.get("/", c => responseHandlerService.handleNonStreamResponse(c, upstream,
            { id: 1, created_at: new Date() } as SgRecord, {} as SgModel, { type: "root" } as SgUser, ApiFormat.OPENAI));
        return app.request("/");
    }

    beforeEach(() => vi.clearAllMocks());

    it.each([204, 205, 304])("does not turn a bodyless %s into a 500", async status => {
        const response = await respond(new Response(null, { status, headers: { "Content-Type": "text/event-stream" } }));
        expect(response.status).toBe(status);
        expect(response.body).toBeNull();
        expect(response.headers.get("Content-Type")).toBeNull();
        expect(recordService.update).toHaveBeenCalledWith(1, expect.objectContaining({
            status: status === 304 ? SgRecordStatus.FAILED : SgRecordStatus.SUCCESS,
        }));
    });

    it.each(["<html>upstream unavailable</html>", ""])("records invalid successful body %j as failed, preserving the upstream reply", async body => {
        const response = await respond(new Response(body, { headers: { "Content-Type": "text/html" } }));
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe("text/html");
        expect(await response.text()).toBe(body);
        expect(recordService.update).toHaveBeenCalledWith(1, expect.objectContaining({
            status: SgRecordStatus.FAILED, failed_code: FailedCode.UPSTREAM_ERROR,
        }));
    });

    it("records a 202 JSON response as successful", async () => {
        const response = await respond(new Response('{"id":"accepted"}', { status: 202 }));
        expect(response.status).toBe(202);
        expect(recordService.update).toHaveBeenCalledWith(1, expect.objectContaining({ status: SgRecordStatus.SUCCESS }));
    });

    it("cancels an unterminated multibyte SSE frame above its byte budget", async () => {
        const cancel = vi.fn();
        // 4000 characters but 12000 bytes; the test config has a 10000-byte budget.
        const bytes = new TextEncoder().encode(`data: ${"中".repeat(4000)}`);
        const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); }, cancel });
        const app = new Hono();
        app.get("/", c => responseHandlerService.handleStreamResponse(c, new Response(body),
            { id: 1, created_at: new Date() } as SgRecord, {} as SgModel, { type: "root" } as SgUser, ApiFormat.OPENAI));
        expect(await (await app.request("/")).text()).toBe("");
        expect(cancel).toHaveBeenCalledOnce();
        expect(recordService.markFailed).toHaveBeenCalledWith(1, FailedCode.SSE_PARSE_ERROR, expect.anything());
    }, 12000);
});


describe("stream reply snapshot lifecycle", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        vi.mocked(recordService.update).mockResolvedValue(1);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("awaits an in-flight snapshot before final persistence and never overlaps snapshot writes", async () => {
        let finishWrite!: () => void;
        vi.mocked(recordService.updateResponsePayload).mockImplementation(() => new Promise(resolve => { finishWrite = resolve; }));
        const { upstream, text } = await startStream();
        await vi.advanceTimersByTimeAsync(1000);
        expect(recordService.updateResponsePayload).toHaveBeenCalledTimes(1);
        upstream.enqueue(event(" second"));
        await vi.advanceTimersByTimeAsync(1000);
        expect(recordService.updateResponsePayload).toHaveBeenCalledTimes(1);
        upstream.enqueue(event("", true));
        await vi.advanceTimersByTimeAsync(0);
        expect(recordService.update).not.toHaveBeenCalled();
        finishWrite();
        expect(await text).toContain("[DONE]");
        expect(recordService.update).toHaveBeenCalledWith(1, expect.objectContaining({
            status: SgRecordStatus.SUCCESS,
            response_data: expect.stringContaining("first second"),
        }));
        expect(vi.getTimerCount()).toBe(0);
    });

    it("keeps forwarding the stream when preview persistence fails", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.mocked(recordService.updateResponsePayload).mockRejectedValue(new Error("storage unavailable"));
        const { upstream, text } = await startStream();
        await vi.advanceTimersByTimeAsync(1000);
        upstream.enqueue(event(" second", true));
        expect(await text).toContain("second");
        expect(recordService.markFailed).not.toHaveBeenCalled();
        expect(recordService.update).toHaveBeenCalledWith(1, expect.objectContaining({ status: SgRecordStatus.SUCCESS }));
        expect(vi.getTimerCount()).toBe(0);
    });
});
