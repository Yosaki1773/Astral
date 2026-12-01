import type { ProtocolStreamEvent } from "../protocolConverter/protocolTypes";

/** 完整解析出的 SSE 块：带 data 的真实事件，或仅含注释行的心跳 */
interface SSESplitBlock extends ProtocolStreamEvent {
    /** 事件块内原样的注释行（如 `: ping`）；纯注释块（心跳）以此字段透传 */
    comment?: string;
}

/** 拆帧结果：仅保留对下游有效的内容（有效事件 + 心跳块） */
interface SplitSSEValidResult {
    events: SSESplitBlock[];   // 完整块（含心跳）
    remainingBuffer: string;
}

function splitEvents(buffer: string, atEnd = false): SplitSSEValidResult {
    const events: SSESplitBlock[] = [];
    let frameStart = 0;
    let lineStart = 0;
    for (let i = 0; i < buffer.length; i++) {
        if (buffer[i] !== "\r" && buffer[i] !== "\n") continue;
        // 尾部 CR 可能是下一段 CRLF 的一半；只解析已经确定的行界。
        if (!atEnd && buffer[i] === "\r" && i === buffer.length - 1) break;
        const lineEnd = i;
        if (buffer[i] === "\r" && buffer[i + 1] === "\n") i++;
        if (lineEnd === lineStart) {
            const event = parseEvent(buffer.slice(frameStart, lineEnd));
            if (event) events.push(event);
            frameStart = i + 1;
        }
        lineStart = i + 1;
    }
    return { events, remainingBuffer: buffer.slice(frameStart) };
}


function parseEvent(event: string): SSESplitBlock | null {
    const lines = event.split(/\r\n|\r|\n/);
    const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(line[5] === " " ? 6 : 5))
        .join("\n");

    // 无 data：
    // - 仅含注释行（以 : 开头）→ 心跳事件，调用方原样透传做下游 keep-alive
    // - 完全空白 → 不是事件，返回 null 剔除
    if (!data) {
        const comment = lines.filter((line) => line.startsWith(":")).join("\n");
        return comment ? { data: "", comment } : null;
    }

    const eventType = lines.find((line) => line.startsWith("event:"))?.slice(6).trim() || undefined;
    const id = lines.find((line) => line.startsWith("id:"))?.slice(3).trim() || undefined;
    return { data, event: eventType, id };
}


export default {
    splitEvents,
    parseEvent,
};
