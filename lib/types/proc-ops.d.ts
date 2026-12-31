/**
 * The node's process core: real process trees on the remote machine, with the
 * same observable semantics as dsh's own local backend.
 *
 * Three properties drive the shape of this module, and all three are the ones
 * a naive `child_process.spawn` gets wrong:
 *
 * 1. **Termination is tree-scoped.** A child that spawns helpers leaves them
 *    behind if only the direct pid is signalled: killing `npm run build` while
 *    `esbuild` keeps running is the ordinary failure. So every child is spawned
 *    `detached` and signalled as a process GROUP (`-pid`), with the direct child
 *    as the fallback when the group is already gone. Windows has no POSIX groups
 *    and terminates the tree via `taskkill /T` instead.
 *
 * 2. **Collected output is bounded, offset-addressed, and non-consuming.** Two
 *    independent readers must be able to read one stream without eating each
 *    other's bytes, so a collector keeps a byte-indexed window and hands out
 *    deltas. Overflow keeps the TAIL (the diagnostic end of a build log) and
 *    reports that it dropped the head rather than silently truncating; a spill
 *    file keeps the complete stream recoverable when the caller asked for one.
 *
 * 3. **This file is self-contained.** It runs on a remote machine that has Node
 *    and nothing else — no `@deepseek-ai/*` packages, no dsh. The failure
 *    vocabulary below is a local string union mirroring `NodeErrorCode`, exactly
 *    as `fs-ops.ts` mirrors `FsErrorCode`, so the adapter forwards a code
 *    instead of translating it through a second place that can disagree.
 *
 * A process handle outlives the channel that spawned it: this module holds no
 * reference to the socket. That is what lets a network blip leave a running
 * build alone, and it is why the host has to fail its own callers explicitly
 * rather than being told by the node that nothing is running any more.
 * @module dsh-remote-node-agent/proc-ops
 */
import type { Duplex } from 'node:stream';
/**
 * One bounded, offset-addressed output window.
 *
 * Reads are whole-stream byte coordinates owned by the caller: `readFrom(0)`
 * after settlement is the batch result, and a later `readFrom(nextOffset)`
 * returns only what arrived since. Nothing is consumed, so a second reader
 * starting at 0 sees the same bytes.
 */
export declare class OutputCollector {
    private readonly chunks;
    /** Bytes currently retained in the in-memory window. */
    private retained;
    /** Bytes dropped from the HEAD of the stream by the cap. */
    private dropped;
    /** Every byte ever received, retained or not: the whole-stream length. */
    private total;
    private sealed;
    private spill;
    private spilled;
    private spillBroke;
    private spillPath;
    private readonly maxBytes;
    private readonly spillCap;
    /**
     * Called with every chunk that arrives, for a consumer that forwards bytes
     * live rather than reading the window later. Set by the agent once the stream
     * that carries this output exists.
     */
    onChunk: ((bytes: Buffer) => void) | undefined;
    /**
     * @param maxBytes - in-memory cap; overflow keeps the tail.
     * @param spillMaxBytes - whole-stream cap when a spill file should be kept.
     * @param label - stream name, used to name the spill file.
     * @param spillDir - directory for spill files.
     */
    constructor(maxBytes: number, spillMaxBytes: number | undefined, label: string, spillDir: string);
    /**
     * Append one chunk, trimming the in-memory window and feeding the spill.
     *
     * Trimming is to EXACTLY the cap, slicing inside a chunk when it straddles
     * the boundary. Keeping whole chunks instead would retain more than the caller
     * asked for and, more importantly, would return a different tail than the
     * harness's own local backend for the same stream — and this module's whole
     * contract is that a caller cannot tell which machine ran the process.
     * @param chunk - bytes that arrived on the stream.
     */
    push(chunk: Buffer): void;
    /** Stop accepting spill writes; the retained window stays readable. */
    seal(): void;
    /**
     * Read everything retained since a whole-stream offset.
     *
     * Non-consuming: the same offset may be read again, and two readers with
     * independent cursors never interfere.
     * @param fromByte - the offset to resume from (a prior read's `nextOffset`).
     * @returns the delta text, the next offset, and whether the head was lost.
     */
    readFrom(fromByte: number): {
        text: string;
        nextOffset: number;
        lossy: boolean;
        spillPath?: string;
    };
}
/** One live managed process. */
export interface ProcHandle {
    readonly pid: number;
    readonly collected: {
        stdout?: OutputCollector;
        stderr?: OutputCollector;
    };
    readonly stdin: NodeJS.WritableStream | undefined;
    /** Separate byte-mode control channel (fd 7), when the caller requested one. */
    readonly control: Duplex | undefined;
    /** Settles with the root's exit facts; rejects only for spawn-level failures. */
    readonly done: Promise<{
        exitCode: number | null;
        signal: string | null;
    }>;
    /**
     * Deliver one signal to the whole process TREE.
     *
     * Not `child.kill`: signalling only the direct child is exactly the bug this
     * module exists to avoid, and a caller asking to signal a managed process
     * means the tree it leads.
     * @param signal - the signal to deliver.
     */
    signal(signal: NodeJS.Signals): void;
    /** SIGTERM → grace → SIGKILL escalation on the tree. Idempotent. */
    terminate(): void;
}
/**
 * Spawn one managed process tree.
 * @param spec - a fully specified request; no defaults are applied here.
 * @param spillDir - directory for spill files.
 * @param onPipe - receives raw chunks for streams whose mode is `'pipe'`, which
 *   are forwarded live rather than collected. Collect-mode streams never reach
 *   it: their bytes stay in the node's window for offset-addressed reads.
 * @returns the live handle.
 */
export declare function spawnProcess(spec: {
    argv: readonly string[];
    cwd: string;
    stdio: {
        stdin: 'ignore' | 'pipe' | {
            readonly data: string;
        };
        stdout: 'pipe' | {
            maxBytes: number;
            spillMaxBytes?: number;
        };
        stderr: 'pipe' | {
            maxBytes: number;
            spillMaxBytes?: number;
        };
        control?: 'pipe';
    };
    graceMs: number;
    env?: NodeJS.ProcessEnv;
}, spillDir: string, onPipe?: (kind: 'stdout' | 'stderr' | 'control', bytes: Buffer) => void): ProcHandle;
/**
 * Resolve one executable in this machine's own namespace.
 *
 * Relative paths containing a separator are refused rather than guessed at:
 * the resolution base is undefined, and silently resolving against the agent's
 * cwd would run a different program than the caller named.
 * @param command - an absolute path or a bare PATH name.
 * @param env - explicit environment used for the lookup.
 * @returns the usable executable path.
 */
export declare function resolveExecutable(command: string, env?: Readonly<Record<string, string>>): Promise<string>;
/** Create a private directory for this agent run's spill files. */
export declare function privateSpillDir(): string;
