import { FailedCode } from "../constants";
import abortTimeoutUtil from "../util/abortTimeoutUtil";

export const INTERRUPTED = new abortTimeoutUtil.TaggedError(FailedCode.UPSTREAM_INTERRUPTED, "Operator interrupted upstream attempt");
export const RETRY_COMMANDS = ["interrupt", "pause", "resume", "cancel"] as const;
export type RetryCommand = typeof RETRY_COMMANDS[number];

interface RetryPolicy {
    enabled: boolean;
    timeout_minutes: number;
}

const sessions = new Map<number, GatewayRetrySession>();

class GatewayRetrySession {
    private attempt?: AbortController;
    private finished = false;
    private terminal?: InstanceType<typeof abortTimeoutUtil.TaggedError>;
    private hold: "paused" | "interrupted" | null = null;
    private remaining: number | null = null;
    private deadline: number | null = null;
    private timer?: ReturnType<typeof setTimeout>;
    private unsubscribe: () => void;
    private wake?: () => void;
    private backoffUntil = 0;
    private retryAfter = 0;
    private attempts = 0;

    constructor(readonly id: number, readonly tenantId: number, private readonly policy: RetryPolicy, clientSignal: AbortSignal) {
        this.unsubscribe = abortTimeoutUtil.onSignalAbort(clientSignal, () => {
            this.stop(FailedCode.CLIENT_DISCONNECTED, "Client disconnected");
        });
    }

    get autoEnabled(): boolean { return this.policy.enabled; }
    get paused(): boolean { return this.hold !== null; }

    private stop(code: FailedCode, message: string): void {
        if (this.finished || this.terminal) return;
        this.terminal = new abortTimeoutUtil.TaggedError(code, message);
        this.freeze();
        this.attempt?.abort(this.terminal);
        this.wake?.();
    }

    private freeze(): void {
        if (this.deadline !== null) this.remaining = Math.max(0, this.deadline - performance.now());
        this.deadline = null;
        clearTimeout(this.timer);
    }

    private arm(): void {
        if (this.remaining === null || this.hold || this.deadline !== null) return;
        this.deadline = performance.now() + this.remaining;
        this.timer = setTimeout(() => this.stop(FailedCode.RETRY_TIMEOUT, "Gateway retry deadline exceeded"), this.remaining);
    }

    check(): void {
        if (this.deadline !== null && performance.now() >= this.deadline) {
            this.stop(FailedCode.RETRY_TIMEOUT, "Gateway retry deadline exceeded");
        }
        if (this.terminal) throw this.terminal;
    }

    startBudget(): void {
        if (!this.autoEnabled || this.remaining !== null) return;
        this.remaining = this.policy.timeout_minutes * 60_000;
        this.arm();
    }

    delay(ms: number, retryAfterMs = 0): void {
        this.backoffUntil = performance.now() + ms;
        this.honorRetryAfter(retryAfterMs);
    }

    honorRetryAfter(ms: number): void {
        this.retryAfter = Math.max(this.retryAfter, performance.now() + ms);
    }

    canDispatch(): boolean {
        this.check();
        return !this.hold && Math.max(this.backoffUntil, this.retryAfter) <= performance.now();
    }

    async ready(signal?: AbortSignal): Promise<void> {
        while (true) {
            signal?.throwIfAborted();
            if (this.canDispatch()) return;
            const delay = this.hold ? undefined : Math.max(this.backoffUntil, this.retryAfter) - performance.now();
            await new Promise<void>(resolve => {
                const timer = delay === undefined ? undefined : setTimeout(resolve, delay);
                this.wake = () => { clearTimeout(timer); resolve(); };
            });
            this.wake = undefined;
        }
    }

    begin(): AbortSignal {
        this.check();
        this.attempt = new AbortController();
        return this.attempt.signal;
    }

    dispatched(): number { return ++this.attempts; }

    endAttempt(signal: AbortSignal): void {
        if (this.attempt?.signal === signal) this.attempt = undefined;
    }

    commit(signal?: AbortSignal): boolean {
        this.check();
        if (signal?.aborted || this.finished || this.hold === "interrupted") return false;
        this.finished = true;
        this.freeze();
        this.unsubscribe();
        return true;
    }

    snapshot() {
        if (this.finished || this.terminal) return null;
        const inFlight = !!this.attempt && !this.attempt.signal.aborted;
        const actions: RetryCommand[] = ["cancel"];
        if (inFlight) actions.push("interrupt");
        if (this.hold || (!inFlight && this.remaining !== null)) actions.push("resume");
        if (!this.hold && this.remaining !== null) actions.push("pause");
        return {
            phase: this.hold ?? (inFlight ? (this.remaining === null ? "requesting" : "retrying") : "waiting"),
            in_flight: inFlight,
            attempts: this.attempts,
            remaining_ms: this.deadline === null ? this.remaining : Math.max(0, Math.ceil(this.deadline - performance.now())),
            actions,
        };
    }

    command(action: RetryCommand): boolean {
        try { this.check(); } catch { return false; }
        if (!this.snapshot()?.actions.includes(action)) return false;
        switch (action) {
            case "interrupt":
                this.hold = "interrupted";
                this.freeze();
                this.attempt?.abort(INTERRUPTED);
                break;
            case "pause":
                this.hold = "paused";
                this.freeze();
                break;
            case "resume":
                this.hold = null;
                this.backoffUntil = 0;
                this.arm();
                break;
            case "cancel":
                this.stop(FailedCode.RETRY_CANCELLED, "Request cancelled by a gateway administrator");
                break;
        }
        this.wake?.();
        return true;
    }

    close(): void {
        this.finished = true;
        this.freeze();
        this.unsubscribe();
        sessions.delete(this.id);
    }
}

function open(id: number, tenantId: number, policy: RetryPolicy, signal: AbortSignal): GatewayRetrySession {
    const session = new GatewayRetrySession(id, tenantId, policy, signal);
    sessions.set(id, session);
    return session;
}

function get(id: number, tenantId: number): GatewayRetrySession | undefined {
    const session = sessions.get(id);
    return session?.tenantId === tenantId ? session : undefined;
}

function activeIds(tenantId?: number): number[] {
    return [...sessions.values()].filter(session => tenantId === undefined || session.tenantId === tenantId).map(session => session.id);
}

export type { GatewayRetrySession };
export default { open, get, activeIds, isActive: (id: number) => sessions.has(id) };
