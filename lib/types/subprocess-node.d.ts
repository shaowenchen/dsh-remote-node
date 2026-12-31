/**
 * `ctx.subprocess` backed by a remote node.
 *
 * This is the second half of the execution world `dsh-remote-node/fs`
 * starts. With both mounted, the agent's commands, terminals, and language
 * servers run on the remote machine exactly as its file operations do — and the
 * two describe ONE world, which is the invariant the harness's architecture
 * rests on: the paths the filesystem resolves are the paths these processes
 * run in, and the executables they resolve come from the same namespace.
 *
 * Four properties this class owns:
 *
 * 1. **A missing node is a failed world, not local execution.** Every operation
 *    goes through the registry, which refuses with `disconnected` when nothing
 *    is registered. There is deliberately no fallback: if a drop could degrade
 *    into "run it on the host", the agent would execute commands on the harness
 *    machine while the user believes it is working on the remote one.
 *
 * 2. **Collected output is pulled, not buffered.** The seam's reader is
 *    offset-addressed and synchronous — `readFrom(fromByte)` — so the node keeps
 *    the byte window and this adapter asks for deltas. Buffering whole streams on
 *    the host would defeat the cap the node already applies.
 *
 * 3. **Terminals are the one push-shaped stream.** A terminal's output is a
 *    `Readable` in the seam, so this adapter forwards payload frames as they
 *    arrive into a real `Readable`, and ends it when the node says the terminal
 *    exited.
 *
 * 4. **`inherit` is refused, not reinterpreted.** The node's own stdout is not
 *    the host's, so passing a descriptor through would print a remote build's
 *    output on the wrong machine. A spec that asks for it fails loudly.
 *
 * `spawnTerminal` requires a PTY on the node. Where the node has no substrate it
 * says so at registration and this adapter surfaces `unsupported` rather than
 * silently degrading a terminal into a pipe, which would change how the user's
 * shell behaves without telling anyone.
 * @module dsh-remote-node/subprocess
 */
import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { SubprocessRuntime, type SubprocessHandle, type SubprocessSpawnSpec, type SubprocessTerminalHandle, type SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess';
/** Plugin configuration. */
export interface Config {
    /**
     * Accepted for symmetry with the local backend and deliberately unused; see
     * the equivalent note in `dsh-remote-node/fs`. The execution world's
     * working directory belongs to the NODE.
     */
    cwd?: string;
}
/**
 * Failure raised by this adapter.
 *
 * The seam has no error vocabulary of its own — it throws plain `Error`s — but
 * keeping a code on ours lets a caller distinguish a policy refusal from an
 * infrastructure failure, which is the distinction the harness branches on.
 */
export declare class RemoteSubprocessError extends Error {
    readonly code: string;
    constructor(code: string, message: string, options?: {
        cause?: unknown;
    });
}
/** The node-backed subprocess runtime. Mounts as `ctx.subprocess`. */
export declare class NodeSubprocessRuntime extends SubprocessRuntime {
    static Config: Schema<Config>;
    /**
     * The registry is a hard dependency, so it is declared rather than merely
     * reached for.
     *
     * cordis guards every service read: touching a property that is not in the
     * context's own store and not in its `inject` set throws `cannot get property
     * "nodeRegistry" without inject` — before any command runs, and with a message
     * that describes the mechanism rather than the problem. Declaring it is also
     * what makes the ordering work: cordis parks this plugin until the registry
     * appears, so the two can be loaded in either order.
     */
    static inject: string[];
    /**
     * The node registry.
     *
     * Read through the context rather than captured in the constructor: the
     * declaration above guarantees it is present by the time anything here runs,
     * and going through `this.ctx` keeps the read on the current fiber. The
     * undefined branch is unreachable in a correct composition and exists only so
     * a mis-built one fails with a sentence instead of a property access error.
     */
    private get registry();
    constructor(ctx: Context, config?: Config);
    /**
     * Inspect shell-selection facts in the node's execution environment.
     * @param signal - aborts the round-trip.
     * @returns platform and preferred shell, resolved on the node.
     */
    terminalEnvironment(signal?: AbortSignal): Promise<{
        platform: 'posix' | 'windows';
        defaultShell?: string;
    }>;
    /**
     * Resolve one executable in the node's own namespace.
     * @param command - an absolute path or bare PATH name.
     * @param env - explicit environment used for the lookup.
     * @param signal - aborts the round-trip.
     * @returns the canonical executable path on the node.
     */
    resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>;
    /**
     * Start one managed process on the node.
     *
     * Returns as soon as the node reports the process live, which is what makes
     * streaming possible: the caller gets the pid and readers before the process
     * has finished.
     * @param spec - argv, directory, stdio dispositions, grace, cancellation, environment.
     * @returns the live handle.
     */
    spawn(spec: SubprocessSpawnSpec): SubprocessHandle;
    /**
     * One offset-addressed reader over the node's collected window.
     *
     * The seam's reader is synchronous while the node is not, so this keeps a
     * local mirror of the window and answers from it. Two things keep the mirror
     * honest, and both matter:
     *
     * - A background poll runs while the process is alive, so a caller polling
     *   `readFrom` during a long build sees output as it appears.
     * - The handle's `done` resolves only after one final sync, so the batch shape
     *   — "await done, then read everything" — always sees the complete window.
     *     Without that second part the last bytes of every process would race the
     *     outcome and be missed, which is the failure a test caught here.
     *
     * The mirror is only ever a PREFIX of the node's window, so an answer is never
     * wrong, only possibly stale.
     * @param which - the stream to read.
     * @param pid - the process that produced it.
     * @returns the seam's reader and a `sync` the handle awaits before settling.
     */
    private readerFor;
    /**
     * Allocate a real terminal on the node.
     * @param spec - argv, cwd, environment, dimensions, grace, cancellation.
     * @returns the live terminal handle.
     */
    spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle>;
}
export default NodeSubprocessRuntime;
