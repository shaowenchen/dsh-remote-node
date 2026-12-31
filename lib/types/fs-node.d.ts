/**
 * `ctx.fs` backed by a remote node.
 *
 * This is the adapter the whole protocol exists for. It implements the
 * `FileSystem` seam and forwards every operation to whatever machine is
 * currently connected on `ctx.nodeRegistry` — so the agent's file reads,
 * writes, and edits happen there, while the agent loop and session state stay
 * on the host.
 *
 * Three properties this class owns:
 *
 * 1. **A missing node is a failed world, not the host filesystem.** Every
 *    operation goes through the registry, which refuses with `disconnected`
 *    when nothing is registered. There is deliberately no fallback path here:
 *    if a drop could degrade into "use the local filesystem", the agent would
 *    edit the harness host's files while the user believes it is working on the
 *    remote machine.
 *
 * 2. **Failures keep their code.** The node's error vocabulary mirrors
 *    `FsErrorCode` by name precisely so a code crosses the wire unchanged.
 *    Translating through a local table would give the policy layer above a
 *    different answer depending on where execution happened.
 *
 * 3. **Guards run on the node.** `writeText` and `editText` are single
 *    operations, not a host-side stat followed by a write: the node checks the
 *    version inside the same critical section that publishes, so no window
 *    exists between check and write for another writer to slip through.
 *
 * `sandboxMode` stays `undefined` — this backend does not confine mutations
 * itself. Confinement on a node is an OS-level property of how the agent runs
 * (an unprivileged user, a container), not something this adapter can enforce
 * from the host side. See SECURITY.md.
 * @module dsh-remote-node/fs
 */
import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { FileSystem, FsVersion, type FsDeleteOutcome, type FsDirEntry, type FsEditOutcome, type FsEditRequest, type FsInfo, type FsMoveOutcome, type FsPathInfo, type FsTarget, type FsWriteBytesOutcome, type FsWriteIntent, type FsWriteOutcome } from '@deepseek-ai/dsh-fs';
/** Plugin configuration. */
export interface Config {
    /**
     * Accepted for symmetry with the local backend and deliberately unused.
     *
     * The execution world's working directory belongs to the NODE — the registry
     * already carries it and the agent resolves relative paths against it. A host
     * that tried to set it here would be claiming to know the remote layout,
     * which this adapter must never assume.
     */
    cwd?: string;
}
/** The node-backed filesystem. Mounts as `ctx.fs`. */
export declare class NodeFileSystem extends FileSystem {
    static Config: Schema<Config>;
    /**
     * The registry is a hard dependency, so it is declared rather than merely
     * reached for.
     *
     * cordis guards every service read: touching a property that is not in the
     * context's own store and not in its `inject` set throws `cannot get property
     * "nodeRegistry" without inject` — before any operation runs, and with a
     * message that describes the mechanism rather than the problem. Declaring it
     * is also what makes the ordering work: cordis parks this plugin until the
     * registry appears, so the two can be loaded in either order.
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
     * Run one operation on the registered node.
     * @param op - the operation name.
     * @param args - its arguments.
     * @param what - a verb for the error message when the failure is host-side.
     * @param signal - the caller's abort signal.
     * @returns the node's result.
     */
    private call;
    /**
     * Resolve a path into a stable target.
     *
     * The node does the work, because target identity must be derived from the
     * remote machine's own path rules — a host that normalized here would be
     * wrong on the first Windows or case-insensitive node.
     * @param path - the path to resolve.
     * @param opts - optional cwd override and cancellation signal.
     * @returns the stable target.
     */
    resolve(path: string, opts?: {
        cwd?: string;
        signal?: AbortSignal;
    }): Promise<FsTarget>;
    /**
     * The absolute path a subprocess on the node can open.
     *
     * The target key IS that path in this world, but it is asked for from the node
     * rather than unwrapped from the key: the seam is explicit that a target key
     * stays opaque to consumers, and having one place derive both facts keeps them
     * from drifting apart.
     * @param target - the resolved target.
     * @returns an absolute path in the node's namespace.
     */
    processPath(target: FsTarget): string;
    /**
     * The node's filesystem is a different world from the host's, so no host path
     * maps into it. Reporting a mapping would invite a caller to hand a host path
     * to a node process, which is the failure this backend exists to prevent.
     * @param hostPath - an absolute path on the harness host.
     * @returns always undefined.
     */
    processPathFromHostPath(hostPath: string): string | undefined;
    /**
     * The canonical `file:` URI for a target.
     *
     * Synchronous, and the node's answer would be another round-trip for a value
     * derivable from the key — so it is derived here. The node runs the same
     * platform-agnostic encoding, and a mismatch on a remote platform would show
     * up as a wrong URI rather than a silent corruption.
     * @param target - the resolved target.
     * @returns the target's file URI.
     */
    fileUrl(target: FsTarget): string;
    /**
     * Whether one target contains another.
     *
     * Answered by the node, because containment is a property of the remote
     * path rules (`/srv/w` contains `/srv/w/x` on POSIX but not on Windows).
     * @param parent - canonical directory target.
     * @param child - canonical candidate target.
     * @returns true when child is parent or inside it.
     */
    contains(parent: FsTarget, child: FsTarget): boolean;
    /**
     * Return target metadata, or `undefined` when the target does not exist.
     *
     * Absence is `undefined` rather than a thrown `FS_NOT_FOUND`: callers probe
     * for targets that are not there yet, and the seam reserves the throw for
     * operations that require existence.
     * @param target - the resolved target to stat.
     * @param signal - aborts the round-trip.
     * @returns metadata, or undefined for an absent target.
     */
    stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined>;
    /**
     * Return path metadata without following a final symlink.
     * @param path - the path to inspect.
     * @param opts - cwd override for a relative path.
     * @param signal - aborts the round-trip.
     * @returns metadata, or undefined for an absent path.
     */
    lstat(path: string, opts?: {
        cwd?: string;
    }, signal?: AbortSignal): Promise<FsPathInfo | undefined>;
    /**
     * Read a whole regular text file.
     * @param target - the resolved target.
     * @param signal - aborts the round-trip.
     * @returns the decoded content.
     */
    readText(target: FsTarget, signal?: AbortSignal): Promise<string>;
    /**
     * Stream a whole regular text file as decoded chunks.
     *
     * The node currently returns the whole text in one result, so this yields it
     * as a single chunk. The seam's contract is about what a consumer sees, and a
     * one-chunk iterator is a truthful implementation of it; framing the chunks
     * onto the wire is a separate change that does not alter this signature.
     * @param target - the resolved target.
     * @param signal - aborts the round-trip.
     * @returns the decoded chunk iterable.
     */
    streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>>;
    /**
     * Read a whole regular file as raw bytes under an inclusive cap.
     * @param target - the resolved target.
     * @param signal - aborts the round-trip.
     * @param maxBytes - inclusive byte cap on the complete content.
     * @returns the raw content.
     */
    readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>;
    /**
     * Read one bounded byte window of a regular file.
     * @param target - the resolved target.
     * @param range - 0-based offset and maximum length.
     * @param signal - aborts the round-trip.
     * @returns the window's bytes.
     */
    readByteRange(target: FsTarget, range: {
        offset: number;
        length: number;
    }, signal?: AbortSignal): Promise<Uint8Array>;
    /**
     * List direct children of a directory in stable name order.
     * @param target - the resolved directory target.
     * @param signal - aborts the round-trip.
     * @returns one entry per direct child.
     */
    listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]>;
    /**
     * Atomically create or replace UTF-8 text under an optional guard.
     *
     * One round-trip, deliberately: the node checks the guard and publishes in a
     * single critical section, so a host-side stat followed by a write would
     * reintroduce exactly the race the guard exists to close.
     * @param target - the resolved target.
     * @param content - the full new content.
     * @param expected - the write intent guarding the write.
     * @param signal - aborts before publication.
     * @param sandboxPolicy - accepted and ignored; see the class note on
     *   `sandboxMode`.
     * @returns the outcome, including the version the write produced.
     */
    writeText(target: FsTarget, content: string, expected?: FsWriteIntent, signal?: AbortSignal, sandboxPolicy?: unknown): Promise<FsWriteOutcome>;
    /**
     * Atomically create or replace one file from exact bytes.
     * @param target - the resolved target.
     * @param data - the exact bytes to store.
     * @param expected - the write intent guarding the write.
     * @param signal - aborts before publication.
     * @param sandboxPolicy - accepted and ignored; see the class note on
     *   `sandboxMode`.
     * @returns the outcome, including the version the write produced.
     */
    writeBytes(target: FsTarget, data: Uint8Array, expected?: FsWriteIntent, signal?: AbortSignal, sandboxPolicy?: unknown): Promise<FsWriteBytesOutcome>;
    /**
     * Atomically edit literal text under an optional version guard.
     * @param target - the resolved target.
     * @param edit - the literal search/replace request.
     * @param expected - the version guard.
     * @param signal - aborts before publication.
     * @param sandboxPolicy - accepted and ignored; see the class note on
     *   `sandboxMode`.
     * @returns the outcome, including the version the edit produced.
     */
    editText(target: FsTarget, edit: FsEditRequest, expected?: {
        version: FsVersion;
    }, signal?: AbortSignal, sandboxPolicy?: unknown): Promise<FsEditOutcome>;
    /**
     * Atomically apply parsed hunks under an optional version guard.
     * @param target - the resolved target.
     * @param hunks - ordered hunks from the patch parser.
     * @param expected - the version guard.
     * @param signal - aborts before publication.
     * @param sandboxPolicy - accepted and ignored; see the class note on
     *   `sandboxMode`.
     * @returns the outcome, including the LF-normalized text on both sides.
     */
    patchText(target: FsTarget, hunks: Parameters<FileSystem['patchText']>[1], expected?: {
        version: FsVersion;
    }, signal?: AbortSignal, sandboxPolicy?: unknown): Promise<FsEditOutcome>;
    /**
     * Remove a regular file under an optional version guard.
     * @param target - the resolved file target.
     * @param expected - the version guard.
     * @param signal - aborts before removal.
     * @param sandboxPolicy - accepted and ignored; see the class note on
     *   `sandboxMode`.
     * @returns the bounded removed text basis, or null.
     */
    deleteFile(target: FsTarget, expected?: {
        version: FsVersion;
    }, signal?: AbortSignal, sandboxPolicy?: unknown): Promise<FsDeleteOutcome>;
    /**
     * Publish the source text (optionally patched) at the destination, then
     * remove the source. Source-removal failure is reported in the outcome
     * rather than thrown, because the destination is already published.
     * @param source - the resolved source target.
     * @param destination - the resolved destination target.
     * @param options - optional hunks and source/destination guards.
     * @param signal - aborts before publication.
     * @param sandboxPolicy - accepted and ignored; see the class note on
     *   `sandboxMode`.
     * @returns the move outcome.
     */
    moveFile(source: FsTarget, destination: FsTarget, options: Parameters<FileSystem['moveFile']>[2], signal?: AbortSignal, sandboxPolicy?: unknown): Promise<FsMoveOutcome>;
}
export default NodeFileSystem;
