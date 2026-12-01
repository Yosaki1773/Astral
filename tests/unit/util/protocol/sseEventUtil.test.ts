import { describe, expect, it } from "vitest";
import sseEventUtil from "../../../../src/util/protocol/sseEventUtil";

describe("sseEventUtil", () => {
    it("should split complete events and preserve remaining buffer", () => {
        const result = sseEventUtil.splitEvents(
            "event: one\ndata: 1\n\nevent: two\ndata: 2\n\ndata: partial",
        );

        expect(result.events).toEqual([
            { event: "one", data: "1" },
            { event: "two", data: "2" },
        ]);
        expect(result.remainingBuffer).toBe("data: partial");
    });

    it("should keep incomplete buffer when there are no complete events", () => {
        const result = sseEventUtil.splitEvents("event: one\ndata: partial");

        expect(result.events).toEqual([]);
        expect(result.remainingBuffer).toBe("event: one\ndata: partial");
    });

    it("should parse data, event and id fields", () => {
        const event = sseEventUtil.parseEvent("id: abc\nevent: message_delta\ndata: {\"type\":\"message_delta\"}");

        expect(event).toEqual({
            id: "abc",
            event: "message_delta",
            data: "{\"type\":\"message_delta\"}",
        });
    });

    it("should join multiple data lines", () => {
        const event = sseEventUtil.parseEvent("event: message\ndata: hello\ndata: world");

        expect(event?.data).toBe("hello\nworld");
    });

    it("should return null for events without data", () => {
        expect(sseEventUtil.parseEvent("event: ping")).toBeNull();
    });

    it("strips only the first separator space from each data line", () => {
        expect(sseEventUtil.parseEvent("data:   first  \ndata:   ")?.data).toBe("  first  \n  ");
    });

    it("keeps a split CRLF in the middle of a data frame", () => {
        const first = sseEventUtil.splitEvents("data: one\r");
        expect(first.events).toEqual([]);
        expect(first.remainingBuffer).toBe("data: one\r");
        expect(sseEventUtil.splitEvents(first.remainingBuffer + "\ndata: two\n\n").events)
            .toEqual([{ data: "one\ntwo" }]);
    });

    it("splits mixed LF, CRLF and bare CR identically when fed a character at a time", () => {
        const source = "id: one\r\ndata: a\r\ndata: b\n\r: ping\r\rdata: c\n\n";
        let remaining = "";
        const events = [];
        for (const char of source) {
            const result = sseEventUtil.splitEvents(remaining + char);
            events.push(...result.events);
            remaining = result.remainingBuffer;
        }
        events.push(...sseEventUtil.splitEvents(remaining, true).events);
        expect(events).toEqual([{ id: "one", data: "a\nb" }, { data: "", comment: ": ping" }, { data: "c" }]);
        expect(sseEventUtil.splitEvents("data: last\r\r", true).events).toEqual([{ data: "last" }]);
    });

    it("should split CRLF-framed events (\\r\\n line endings)", () => {
        const result = sseEventUtil.splitEvents("data: {\"a\":1}\r\n\r\ndata: {\"b\":2}\r\n\r\n");

        expect(result.events).toEqual([
            { data: "{\"a\":1}" },
            { data: "{\"b\":2}" },
        ]);
        expect(result.remainingBuffer).toBe("");
    });

    it("should parse comment-only lines as heartbeat events", () => {
        expect(sseEventUtil.parseEvent(": ping")).toEqual({ data: "", comment: ": ping" });
        expect(sseEventUtil.parseEvent(": ping\n: hb")).toEqual({ data: "", comment: ": ping\n: hb" });
    });

    it("should keep heartbeat comment events and split CRLF between real events", () => {
        const result = sseEventUtil.splitEvents(
            "data: {\"a\":1}\r\n\r\n: hb\r\n\r\ndata: {\"b\":2}\r\n\r\n",
        );

        expect(result.events).toEqual([
            { data: "{\"a\":1}" },
            { data: "", comment: ": hb" },
            { data: "{\"b\":2}" },
        ]);
        expect(result.remainingBuffer).toBe("");
    });

    it("should ignore comment lines inside data events", () => {
        const event = sseEventUtil.parseEvent("data: hello\n: hb");

        expect(event).toEqual({ data: "hello" });
    });
});
