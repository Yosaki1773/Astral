import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { ApiFormat } from "../../src/constants";
import llmApiMiddleware from "../../src/middleware/llmApiMiddleware";

vi.mock("../../src/service/configService", () => ({ default: { getNumber: async () => 16 } }));
vi.mock("../../src/service/userService", () => ({ default: { getUserByToken: async () => ({ id: 1 }) } }));
vi.mock("../../src/middleware/tenantScopeMiddleware", () => ({ resolveScopeForUser: async () => ({ tenantId: 1 }) }));
vi.mock("../../src/service/llmRequestService", () => ({ default: { resolveContext: async () => ({ modelConfig: {} }) } }));
vi.mock("../../src/service/ruleService", () => ({ default: { matchAndCheck: async () => {} } }));

function request(body: BodyInit, contentLength?: string) {
    const app = new Hono<{ Variables: { requestBody: string } }>();
    app.onError((error, c) => c.json({ error: error.message }, (error as { statusCode?: 413 }).statusCode ?? 500));
    app.post("/", llmApiMiddleware.requireLlmRequestContext(ApiFormat.OPENAI), c => c.text(c.get("requestBody")));
    return app.request("/", {
        method: "POST",
        headers: { Authorization: "Bearer test", ...(contentLength ? { "Content-Length": contentLength } : {}) },
        body,
        duplex: "half",
    } as RequestInit, { ROOT_TOKEN: "test" });
}

describe("LLM request body limit", () => {
    it("rejects an oversized declared body", async () => {
        expect((await request('{"model":"x"}', "17")).status).toBe(413);
    });

    it("rejects and cancels a chunked UTF-8 body immediately after crossing the byte limit", async () => {
        const bytes = new TextEncoder().encode('{"model":"中文"}');
        const cancel = vi.fn();
        const body = new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(bytes.subarray(0, 12)); controller.enqueue(bytes.subarray(12)); },
            cancel,
        });
        const response = await request(body, "12");
        expect(response.status).toBe(413);
        expect(cancel).toHaveBeenCalledOnce();
    }, 1000);

    it("preserves UTF-8 JSON exactly at the byte limit", async () => {
        const body = '{"model":"中"}\n';
        const response = await request(body);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(body);
    });
});
