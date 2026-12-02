import { describe, expect, it, vi } from "vitest";
import gatewayRetryService from "../../../src/service/gatewayRetryService";

const policy = { enabled: true, timeout_minutes: 1 };

function open(id: number, enabled = true) {
    const client = new AbortController();
    const session = gatewayRetryService.open(id, 3, { ...policy, enabled }, client.signal);
    return { session, client };
}


describe("gateway request control", () => {
    it("stops the first upstream with automatic retry off, without cancelling the client", async () => {
        const { session, client } = open(1, false);
        try {
            const upstream = session.begin();
            expect(session.command("interrupt")).toBe(true);
            expect(upstream.aborted).toBe(true);
            expect(client.signal.aborted).toBe(false);
            expect(session.commit(upstream)).toBe(false);
            expect(session.snapshot()?.remaining_ms).toBeNull();
            expect(session.command("resume")).toBe(true);
            session.endAttempt(upstream);
            await session.ready();
            expect(session.begin().aborted).toBe(false);
        } finally { session.close(); }
    });

    it("freezes the active budget during soft pause and still accepts in-flight success", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
        const { session } = open(2);
        try {
            session.startBudget();
            const upstream = session.begin();
            await vi.advanceTimersByTimeAsync(10_000);
            expect(session.command("pause")).toBe(true);
            await vi.advanceTimersByTimeAsync(120_000);
            expect(session.snapshot()?.remaining_ms).toBe(50_000);
            expect(upstream.aborted).toBe(false);
            expect(session.commit(upstream)).toBe(true);
            expect(session.command("cancel")).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
        } finally { session.close(); vi.useRealTimers(); }
    });

    it("wakes the normal backoff on resume without bypassing Retry-After", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
        const { session } = open(5);
        try {
            session.startBudget();
            session.delay(5000, 2500);
            let ready = false;
            const waiting = session.ready().then(() => { ready = true; });
            expect(session.command("resume")).toBe(true);
            await vi.advanceTimersByTimeAsync(2499);
            expect(ready).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            await waiting;
            expect(ready).toBe(true);
        } finally { session.close(); vi.useRealTimers(); }
    });

    it("resumes the old budget, aborts at expiration, and never wakes a disconnected hold", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
        const { session } = open(3);
        const disconnected = open(4);
        try {
            session.startBudget();
            const upstream = session.begin();
            await vi.advanceTimersByTimeAsync(55_000);
            session.command("interrupt");
            session.endAttempt(upstream);
            await vi.advanceTimersByTimeAsync(60_000);
            session.command("resume");
            const next = session.begin();
            await vi.advanceTimersByTimeAsync(5000);
            expect(next.aborted).toBe(true);
            await expect(session.ready()).rejects.toMatchObject({ failedCode: "retry_timeout" });

            const running = disconnected.session.begin();
            disconnected.session.command("interrupt");
            disconnected.session.endAttempt(running);
            const waiting = expect(disconnected.session.ready()).rejects.toMatchObject({ failedCode: "client_disconnected" });
            disconnected.client.abort();
            await waiting;
            expect(disconnected.session.command("resume")).toBe(false);
        } finally { session.close(); disconnected.session.close(); vi.useRealTimers(); }
    });
});
