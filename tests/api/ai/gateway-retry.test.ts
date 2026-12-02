import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import config from "../../config";
import { setupAdminUser } from "../../globalSetup";
import dbHelper from "../../helpers/dbHelper";
import mockHelper from "../../helpers/mockHelper";
import requestHelper from "../../helpers/requestHelper";
import modelFixtures from "../../fixtures/modelFixtures";

const requests = new Map<string, ServerResponse[]>();
const cancelled = new Set<ServerResponse>();
const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { model } = JSON.parse(Buffer.concat(chunks).toString()) as { model: string };
    const history = requests.get(model) ?? [];
    history.push(res);
    requests.set(model, history);
    res.on("close", () => { if (!res.writableFinished) cancelled.add(res); });
    if (model === "retry-503" && history.length === 1) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end('{"error":{"message":"busy"}}');
    } else if (model === "retry-json" && history.length === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"error":{"type":"server_error","message":"busy"}}');
    } else if (model === "retry-event" && history.length === 1) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(': abandoned attempt\n\ndata: {"error":{"type":"server_error","message":"busy"}}\n\n');
    } else if (model === "retry-event") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"choices":[{"index":0,"delta":{"content":"accepted"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    } else if (model === "manual-sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(history.length === 1 ? ': abandoned prelude\n\n'
            : 'data: {"choices":[{"index":0,"delta":{"content":"accepted"},"finish_reason":null}]}\n\n');
    } else if (model.startsWith("retry-") || history.length > 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"id":"accepted","choices":[]}');
    }
});

let adminToken: string;
let userToken: string;
let vendorId: number;

async function until<T>(read: () => T | Promise<T>): Promise<NonNullable<T>> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        const result = await read();
        if (result) return result as NonNullable<T>;
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error("Timed out waiting for test request state");
}

async function createModel(name: string, enabled: boolean) {
    const model = modelFixtures.createRandomModel(vendorId, name);
    const response = await requestHelper.post("/model/create.json", {
        ...model, routing_config: { ...model.routing_config, failover: { enabled: false }, retry: { enabled, timeout_minutes: 7 } },
    }, adminToken);
    expect(response.status).toBe(200);
    return Number(response.body.id);
}

function start(model: string, signal: AbortSignal, stream = false): Promise<Response> {
    return fetch(`${config.SERVER_CONFIG.baseUrl}/llm/v1/chat/completions`, {
        method: "POST", signal,
        headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(mockHelper.generateOpenAIChatRequest({ model, stream })),
    });
}

async function liveRecord(modelId: number): Promise<number> {
    return await until(async () => {
        const list = await requestHelper.get(`/record/list.json?model_ids=${modelId}`, adminToken);
        return list.body.list.find((record: { retry_control: { actions: string[] } }) => record.retry_control?.actions.includes("interrupt"))?.id as number | undefined;
    });
}


describe.skipIf(config.TEST_MODE !== "node" || config.isRealMode)("gateway retry over a real Node connection", () => {
    beforeAll(async () => {
        await dbHelper.truncate();
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        adminToken = await setupAdminUser();
        const user = await requestHelper.post("/user/create.json", mockHelper.generateUser(), adminToken);
        userToken = user.body.token;
        const { port } = server.address() as AddressInfo;
        const vendor = await requestHelper.post("/vendor/create.json", {
            type: "other", name: "gateway-retry-local-fixture", token: "test", urls: { openai: `http://127.0.0.1:${port}/v1/chat/completions` },
        }, adminToken);
        expect(vendor.status).toBe(200);
        vendorId = vendor.body.id;
    });

    afterAll(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it("holds and resumes the first attempt even though automatic retry is disabled", async () => {
        const model = "manual-continue";
        const modelId = await createModel(model, false);
        const controller = new AbortController();
        let delivered = false;
        const response = start(model, controller.signal).then(reply => { delivered = true; return reply; });
        try {
            const first = await until(() => requests.get(model)?.[0]);
            const id = await liveRecord(modelId);
            expect((await requestHelper.get(`/record/${id}/retry.json`, userToken)).status).toBe(403);
            const stopped = await requestHelper.post(`/record/${id}/retry.json`, { action: "interrupt" }, adminToken);
            expect(stopped.status).toBe(200);
            expect(stopped.body.control).toMatchObject({ phase: "interrupted", remaining_ms: null });
            await until(() => cancelled.has(first));
            expect(delivered).toBe(false);
            expect((await requestHelper.get(`/record/${id}`, adminToken)).body.status).toBe("processing");
            expect((await requestHelper.del(`/record/${id}`, adminToken)).status).toBe(409);
            expect((await requestHelper.post(`/record/${id}/retry.json`, { action: "resume" }, adminToken)).status).toBe(200);
            expect(await (await response).json()).toMatchObject({ id: "accepted" });
            expect(requests.get(model)).toHaveLength(2);
            expect((await requestHelper.post(`/record/${id}/retry.json`, { action: "resume" }, adminToken)).status).toBe(409);
        } finally { controller.abort(); await response.catch(() => {}); }
    }, 15000);

    it("can terminate a held request with a protocol error or stop it on client disconnect", async () => {
        for (const disconnected of [false, true]) {
            const model = disconnected ? "manual-disconnected" : "manual-cancel";
            const modelId = await createModel(model, true);
            const controller = new AbortController();
            const response = start(model, controller.signal);
            void response.catch(() => {});
            try {
                const first = await until(() => requests.get(model)?.[0]);
                const id = await liveRecord(modelId);
                expect((await requestHelper.post(`/record/${id}/retry.json`, { action: "interrupt" }, adminToken)).status).toBe(200);
                await until(() => cancelled.has(first));
                if (disconnected) {
                    controller.abort();
                    await expect(response).rejects.toMatchObject({ name: "AbortError" });
                    await until(async () => (await requestHelper.get(`/record/${id}`, adminToken)).body.failed_code === "client_disconnected");
                } else {
                    expect((await requestHelper.post(`/record/${id}/retry.json`, { action: "cancel" }, adminToken)).status).toBe(200);
                    const result = await response;
                    expect(result.status).toBe(409);
                    expect(await result.json()).toMatchObject({ error: { code: "retry_cancelled" } });
                }
                expect((await requestHelper.post(`/record/${id}/retry.json`, { action: "resume" }, adminToken)).status).toBe(409);
                expect(requests.get(model)).toHaveLength(1);
            } finally { controller.abort(); await response.catch(() => {}); }
        }
    }, 15000);

    it("can abort an SSE prelude but cannot interrupt a stream after committing", async () => {
        const model = "manual-sse";
        const modelId = await createModel(model, false);
        const controller = new AbortController();
        let delivered = false;
        const completion = start(model, controller.signal, true).then(reply => { delivered = true; return reply; });
        void completion.catch(() => {});
        try {
            const first = await until(() => requests.get(model)?.[0]);
            const id = await liveRecord(modelId);
            expect((await requestHelper.post(`/record/${id}/retry.json`, { action: "interrupt" }, adminToken)).status).toBe(200);
            await until(() => cancelled.has(first));
            expect(delivered).toBe(false);
            expect((await requestHelper.post(`/record/${id}/retry.json`, { action: "resume" }, adminToken)).status).toBe(200);
            const reply = await completion;
            expect((await requestHelper.post(`/record/${id}/retry.json`, { action: "interrupt" }, adminToken)).status).toBe(409);
            requests.get(model)![1].end('data: [DONE]\n\n');
            const body = await reply.text();
            expect(body).toContain("accepted");
            expect(body).not.toContain("abandoned prelude");
        } finally { controller.abort(); await completion.catch(() => {}); }
    }, 15000);

    it.each(["retry-503", "retry-json", "retry-event"])("transparently retries %s before committing", async model => {
        await createModel(model, true);
        const response = await start(model, AbortSignal.timeout(8000), model === "retry-event");
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).toContain("accepted");
        expect(body).not.toContain("abandoned attempt");
        expect(body).not.toContain("busy");
        expect(requests.get(model)).toHaveLength(2);
    });

    it("rejects malformed retry settings and preserves settings omitted by an old editor", async () => {
        const name = "retry-settings";
        const id = await createModel(name, true);
        const model = modelFixtures.createRandomModel(vendorId, name);
        const malformed = await requestHelper.put(`/model/${id}`, {
            ...model, routing_config: { ...model.routing_config, retry: { enabled: true, timeout_minutes: 0 } },
        }, adminToken);
        expect(malformed.status).toBe(400);
        const legacy = await requestHelper.put(`/model/${id}`, model, adminToken);
        expect(legacy.status).toBe(200);
        expect(legacy.body.routing_config.retry).toEqual({ enabled: true, timeout_minutes: 7 });
    });
});
