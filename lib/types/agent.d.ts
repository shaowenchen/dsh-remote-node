/**
 * The node agent: the process that runs on the remote machine and makes it an
 * execution world.
 *
 * It dials OUT to the harness host, so the remote machine needs no inbound
 * port, no public address, and no NAT traversal. Once registered it answers
 * operation requests by running them locally.
 *
 * Two properties this process owns, both of which the host cannot enforce for
 * it:
 *
 * 1. **It outlives a dropped channel.** A network blip must not kill a running
 *    build, so the process keeps running and the host never reattaches to a
 *    previous generation's handles. Processes it still owns after a drop are
 *    reported as orphaned rather than pretended alive.
 * 2. **It enforces its own sandbox.** Confinement is same-world only; a remote
 *    node replaces the capability rather than registering into `ctx.sandbox`.
 *    What this agent enforces is what the deployment gets.
 *
 * A third follows from those and is the reason the refusal path is not uniform:
 * the channel it dials is single-slot, so two agent processes for one node id
 * contend for it. A `busy` refusal is therefore retried rather than fatal —
 * treating it as fatal turns a duplicate process (or a fast restart, which is
 * the same race) into a dead node instead of a self-healing one. See
 * {@link AgentOptions.busyRetryMs}.
 * @module dsh-remote-node-agent
 */
import { type NodeRefusalCode } from './protocol.ts';
/** Options for one agent connection. */
export interface AgentOptions {
    /** `ws://` or `wss://` URL of the harness host's node channel. */
    url: string;
    /** Node identity registered with the host. Defaults to the machine hostname. */
    nodeId?: string;
    /** Long-lived credential obtained from `dsh node enroll`. */
    credential: string;
    /** Absolute working directory of the execution world. */
    cwd: string;
    /** Agent build version reported in `hello`. */
    agentVersion?: string;
    /** Reconnect backoff floor in milliseconds. @default 500 */
    reconnectMinMs?: number;
    /** Reconnect backoff ceiling in milliseconds. @default 10000 */
    reconnectMaxMs?: number;
    /**
     * How long to wait before retrying a connection the host refused as `busy`,
     * in milliseconds.
     *
     * Retried at a fixed delay rather than through the exponential backoff,
     * because `busy` is not congestion: it says the slot is occupied and will
     * free on its own schedule, so the wait should be long enough to outlast
     * that schedule and no longer. See {@link DEFAULT_BUSY_RETRY_MS}.
     * @default 5000
     */
    busyRetryMs?: number;
    /**
     * What to do with locally owned processes when the channel drops.
     * `orphan` leaves them running; `terminate` reaps them.
     * @default 'orphan'
     */
    onDisconnect?: 'orphan' | 'terminate';
    /** Observation sink; the CLI wires this to stderr. */
    log?: (message: string) => void;
    /**
     * Called when the host refuses this connection for a reason that retrying
     * cannot fix — `protocol` or `auth` — immediately before the agent stops.
     *
     * Distinct from `log` because these two refusals are the ones an operator has
     * to act on, and the exit status should say so: a supervisor set to
     * `on-failure` has to be able to tell "my credential is wrong" (restarting
     * will not help, a human must intervene) from "the process died" (restarting
     * is exactly right). `busy` is deliberately NOT reported here — it is
     * retried, not terminal.
     *
     * Invoked synchronously from the refusal handler. It exists so the caller can
     * decide the exit status and then let the process end normally, flushing
     * stderr, rather than calling `process.exit` mid-write and truncating the
     * very message that explains the refusal.
     * @param code - the refusal code, always `protocol` or `auth`.
     * @param message - the host's own words for the refusal.
     */
    onTerminalRefusal?: (code: NodeRefusalCode, message: string) => void;
}
/**
 * One agent connection, reconnecting until {@link NodeAgent.stop}.
 */
export declare class NodeAgent {
    private readonly opts;
    private socket;
    private stopping;
    private attempt;
    private retry;
    /**
     * Whether the pending {@link retry} is a `busy` wait.
     *
     * Tracked because the two paths that arm a timer want different outcomes and
     * can both run for one connection attempt. A `busy` refusal arms a timer, and
     * the host then CLOSES the socket it refused — so {@link scheduleReconnect}
     * runs too, over the same attempt. Without this flag there is no way to tell
     * that second timer it is redundant, and it is not merely redundant: it is
     * the multiplier. See {@link armRetry}.
     */
    private retryIsBusyWait;
    /**
     * Settles {@link NodeAgent.run} when the agent stops for good.
     *
     * Set by `run()` and called by `stop()`, which is the single funnel every
     * exit goes through — including the retry loop's own give-up paths.
     */
    private finish;
    /**
     * The processes and terminals this agent owns.
     *
     * Deliberately NOT rebuilt per connection: a process outlives the channel
     * that started it, which is what lets a reconnect find a still-running build
     * instead of reporting it gone. Replacing this on reconnect would make every
     * process invisible to the host that just came back.
     */
    private readonly world;
    constructor(options: AgentOptions);
    /**
     * Ensure the execution world's working directory exists, then connect.
     *
     * This runs HERE because this process is the one ON the node: the path is in
     * the node's namespace, so this is the only side that can create it. Telling
     * an operator to `mkdir` it by hand is a step that silently costs a whole
     * session when missed — a missing working directory is not a degraded mode,
     * the first command fails with ENOENT, and the error names the program
     * rather than the directory.
     *
     * `mkdir -p` semantics, and a failure is a warning rather than a refusal: an
     * existing directory this user cannot stat (a permissions quirk, a stale
     * mount) may still work, and refusing to start would turn a maybe into a
     * definite. The spawn-time fallback in `usableCwd` is the real safety net.
     */
    start(): void;
    /**
     * Start, and resolve when the agent stops for good.
     *
     * The awaitable form of {@link start}, for a caller whose process lifetime is
     * the agent's — the CLI. It replaces "start, then park on a promise that
     * never settles": that idiom ends the process by exhausting the event loop,
     * which makes the exit status whatever Node happens to pick rather than what
     * happened. Awaiting the real lifetime lets the caller return a code that
     * means something, and lets Node flush stderr on the way out instead of
     * racing `process.exit` against the diagnostic.
     * @returns a promise that resolves once the agent has stopped reconnecting.
     */
    run(): Promise<void>;
    /** @internal Create `opts.cwd` when it is absent. Never throws. */
    private ensureWorkingDirectory;
    /** Stop reconnecting and close the current socket. */
    stop(): void;
    private log;
    private connect;
    /**
     * Deliver one binary payload frame to the producer waiting for it.
     *
     * Only terminals are push-shaped in this protocol; a frame on any other
     * channel has no registered producer and is dropped rather than guessed at.
     * @param data - the raw binary message.
     */
    private onPayload;
    private handle;
    /** @internal Send one payload frame on the live socket, if there is one. */
    private sendPayload;
    /**
     * Schedule the next connection attempt.
     * @param failure - why the attempt failed, when it never reached `open`.
     *   Reported so an operator can tell a misconfigured proxy from an absent
     *   network without reaching for a packet capture.
     */
    private scheduleReconnect;
    /**
     * Arm the single reconnect timer, replacing any timer already pending.
     *
     * One timer per agent, cleared before it is replaced. Letting a second
     * assignment overwrite the handle without clearing the first is not a leak of
     * a timer: it is a leak of a DIAL. The overwritten timer still fires, so the
     * next attempt is two attempts, each of which can arm two more, and the dial
     * rate doubles per cycle until the process is a flood against the host.
     * @param delay - milliseconds to wait before dialling again.
     * @param busyWait - whether this wait is a `busy` refusal's.
     */
    private armRetry;
}
/** Facts the agent reports at registration. */
export interface AgentIdentity {
    nodeId: string;
    platform: string;
    arch: string;
    home: string;
    protocolVersion: number;
}
/**
 * Describe this machine without connecting, for `dsh-node join` to print.
 * @returns local facts the host will see at registration.
 */
export declare function describeAgent(): AgentIdentity;
