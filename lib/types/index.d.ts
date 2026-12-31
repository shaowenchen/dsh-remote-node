/**
 * The node registry: one remote machine registered as this process's execution
 * world, reachable over an inbound WebSocket the node itself dials.
 *
 * This service owns identity, the channel, liveness, and generation. It owns no
 * filesystem or process meaning — the `./fs` and `./subprocess` entry points
 * translate the capability seams onto {@link NodeRegistry.open}. That split is
 * the same one the E2B family uses: one lifecycle owner, two adapters, neither
 * creating its own world.
 *
 * A disconnected node is a FAILED execution world, not a fallback to the host.
 * {@link NodeRegistry.open} refuses with `disconnected` when no node is
 * registered, which is what keeps an adapter from silently mutating host files
 * that the user believes are remote.
 * @module dsh-remote-node
 */
import { Context, Service } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { type NodeErrorCode, type NodeOperation, type PayloadKind } from './protocol.ts';
export * from './protocol.ts';
export * from './agent.ts';
/** Plugin configuration. */
export interface Config {
    /** Upgrade path the owner claims. @default '/node/v1' */
    path?: string;
    /** Absolute working directory of the execution world on the node. */
    cwd: string;
    /**
     * The credential an agent must present to register.
     *
     * When this is unset AND no `nodeCredential` reference resolves, the channel
     * does not verify anything and any peer that reaches the path can register —
     * the behaviour of every release before this field existed. Setting it is
     * what turns the channel from "network-gated" into "authenticated", and a
     * deployment reachable from outside a trusted network should always set it.
     *
     * A reference to `nodeCredential` (via the credentials service) is preferred
     * where one is available, so the secret never appears in a config file.
     */
    credential?: string;
    /** Ping cadence and pong deadline in milliseconds. @default 2000 */
    heartbeatIntervalMs?: number;
    /**
     * What happens to processes the node still owns when the channel drops.
     * `orphan` leaves them running and reports them as orphaned; `terminate`
     * asks the agent to reap them. @default 'orphan'
     */
    onDisconnect?: 'orphan' | 'terminate';
}
/** A registered node and the facts the adapters read. */
export interface NodeDescriptor {
    nodeId: string;
    agentVersion: string;
    platform: string;
    arch: string;
    capabilities: readonly string[];
    /** Absolute working directory of the execution world. */
    cwd: string;
    /** Increments on every reconnection. */
    generation: number;
}
/** One in-flight logical stream. */
export interface NodeStream {
    /** Payload frames arriving for this stream, ending when it settles. */
    readonly chunks: AsyncIterable<Uint8Array>;
    /**
     * Payload frames tagged with the channel they arrived on.
     *
     * Same bytes as {@link chunks}, but a consumer that must tell a process's
     * stderr from its stdout reads this instead. Both iterators share one queue,
     * so a consumer chooses one of them and never both.
     */
    readonly tagged: AsyncIterable<{
        kind: PayloadKind;
        bytes: Uint8Array;
    }>;
    /** Settles with the operation's result, or rejects with {@link NodeError}. */
    readonly result: Promise<unknown>;
    /** Cancels the stream; the peer answers `op.error` code `cancelled`. */
    cancel(): void;
    /** Writes to the peer's stdin or control channel for this stream. */
    write(bytes: Uint8Array, kind?: 'stdin' | 'control'): void;
}
/** Thrown by every registry failure that crosses to a caller. */
export declare class NodeError extends Error {
    readonly code: NodeErrorCode;
    constructor(code: NodeErrorCode, message: string, options?: {
        cause?: unknown;
    });
}
declare module '@deepseek-ai/cordis' {
    interface Context {
        nodeRegistry: NodeRegistry;
    }
    interface Events {
        /**
         * The registered node went away. Emitted once per connection that reached
         * `ready`; a socket that never registered emits nothing.
         * @param generation - the generation that ended.
         * @param disposition - what the node was told to do with its processes.
         * @mode emit
         */
        'node/disconnected'(generation: number, disposition: 'orphan' | 'terminate'): void;
    }
}
/**
 * Owns the one registered remote execution world.
 *
 * Registration is deliberately single-slot: two agents driving one machine
 * would corrupt each other, so a second connection for the same node id is
 * refused rather than merged.
 */
export declare class NodeRegistry extends Service {
    static Config: Schema<Config>;
    private readonly path;
    private readonly cwd;
    private readonly configuredCredential;
    private readonly heartbeatIntervalMs;
    private readonly onDisconnect;
    private descriptor;
    private socket;
    private generation;
    private nextStreamId;
    private heartbeat;
    private awaitingPong;
    /** Per-stream plumbing, keyed by stream id. Lives for that stream only. */
    private readonly streams;
    /**
     * Report one lifecycle fact on stderr.
     *
     * Deliberately not `ctx.logger`: that service buffers into an in-memory ring
     * with no console exporter in the shipped profiles, so a message sent there
     * is stored and never shown. An operator watching a host needs these on the
     * terminal or in the service journal, which is stderr.
     * @param message - the line to report.
     */
    private note;
    constructor(ctx: Context, config: Config);
    /** The registered node, or `undefined` when no node is connected. */
    get current(): NodeDescriptor | undefined;
    /** The current connection generation; stale handles compare against it. */
    get currentGeneration(): number;
    /**
     * Open one logical stream against the registered node.
     *
     * Refuses with `disconnected` when no node is registered. That refusal is the
     * safety property of this whole design: an adapter must never read an absent
     * execution world as "use the host instead".
     * @param op - the operation to perform.
     * @param args - operation arguments.
     * @returns the stream delivering payload frames and the terminal result.
     */
    open(op: NodeOperation, args: unknown): NodeStream;
    /**
     * Run a unary operation and await its result.
     *
     * Deliberately waits on `result` ALONE and does not drain the payload
     * iterator. `result` already carries every failure path — an `op.error` frame
     * and a mid-stream disconnect both reject it — while the payload is not
     * something a unary caller asked for. Draining it would be worse than
     * pointless: a stream whose payload outlives its reply (`payloadContinues`,
     * which a `proc.spawn` with a piped stream sets) does not end until that
     * stream closes, so awaiting the drain would block for as long as a remote
     * process chooses to keep its pipe open.
     *
     * An operation with a payload to read uses {@link open} instead; this is for
     * the answer-only case.
     *
     * A caller-supplied signal bounds only the WAIT. The cancellation does not
     * reach the node, so an abandoned operation still completes there; what the
     * signal guarantees is that this caller stops waiting, which is what it can
     * observe. Aborting does not kill anything — teardown is an explicit signal.
     * @param op - the operation to perform.
     * @param args - operation arguments.
     * @param signal - aborts the wait.
     * @returns the operation's decoded result.
     */
    invoke<T>(op: NodeOperation, args: unknown, signal?: AbortSignal): Promise<T>;
    /**
     * Verify a `hello` and, if it passes, register the node.
     *
     * Asynchronous because the expected credential may come from the credentials
     * service. Nothing is registered before this settles, so an unverified socket
     * cannot reach an operation or occupy the single slot.
     * @param socket - the socket that sent the hello.
     * @param frame - the hello frame, captured by the caller.
     * @param markRegistered - reports a successful registration back to `adopt`,
     *   which owns the per-socket flag deciding whether a close emits an event.
     */
    private verifyAndRegister;
    /**
     * A resolver for the `nodeCredential` reference, when the credentials service
     * is mounted.
     *
     * Optional by design: a composition without `ctx.credentials` still works,
     * and `credential` in the plugin config remains the universal route.
     * @returns a resolver, or undefined when the service is absent.
     */
    private credentialsResolver;
    /** @internal Adopt a freshly upgraded socket as the node channel. */
    private adopt;
    /** @internal Send a refusal, then close. */
    private refuse;
    /**
     * @internal Probe liveness on the configured cadence.
     *
     * A peer that has not answered the previous ping by the next interval is
     * terminated. The interval is therefore both the cadence and the deadline —
     * a deployment whose event loop or network can stall longer than this must
     * raise `heartbeatIntervalMs` rather than expect a longer grace period.
     */
    private startHeartbeat;
    /** @internal */
    private stopHeartbeat;
    /**
     * @internal Drop the current node and fail every in-flight stream.
     *
     * Failing rather than dropping is the point: a caller waiting on a stream
     * must learn the world went away, not hang.
     */
    private forget;
}
export default NodeRegistry;
