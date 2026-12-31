/**
 * The node's filesystem core: real work on the remote machine, with the same
 * observable semantics as dsh's own local backend.
 *
 * Two properties drive the shape of this module:
 *
 * 1. **Guarded mutations happen HERE, on the node.** A version check followed by
 *    a separate write is a race: another writer can interleave between the stat
 *    and the rename, and the guard silently passes on stale bytes. So the whole
 *    read → check → rewrite sequence runs inside one critical section on the
 *    machine that owns the file, exactly as the local backend does it.
 *
 * 2. **This file is self-contained.** It runs on a remote machine that has Node
 *    and nothing else — no `@deepseek-ai/*` packages, no dsh. So the failure
 *    vocabulary below is a local string union rather than an import, and it
 *    mirrors `FsErrorCode` by name so the host-side adapter can pass a code
 *    through without a lossy mapping.
 *
 * Paths are resolved against the node's own namespace. The host never
 * normalizes, joins, or realpaths a remote path: it has no business knowing the
 * remote platform's rules, and would be wrong on the first Windows or
 * case-insensitive node.
 * @module dsh-remote-node-agent/fs-ops
 */
import { constants } from 'node:fs';
/**
 * The failure vocabulary, mirroring `FsErrorCode` in `@deepseek-ai/dsh-fs`.
 *
 * Kept as a local union so this module has no dsh dependency, and kept
 * name-identical so the adapter forwards a code rather than translating it. A
 * translation table would be a second place for the two sides to disagree, and
 * upstream branches on these codes — a lossy mapping changes behaviour.
 */
export type NodeFsErrorCode = 'FS_NOT_FOUND' | 'FS_NOT_DIRECTORY' | 'FS_NOT_TEXT' | 'FS_NOT_REGULAR_FILE' | 'FS_TOO_LARGE' | 'FS_PERMISSION_DENIED' | 'FS_SANDBOX_DENIED' | 'FS_IO_ERROR' | 'FS_STALE_VERSION' | 'FS_NOT_OBSERVED' | 'FS_AMBIGUOUS_EDIT' | 'FS_EDIT_NOT_FOUND' | 'FS_ABORTED' | 'FS_PATCH_MISMATCH' | 'FS_SAME_TARGET' | 'FS_ALREADY_EXISTS';
/** Failure raised by an operation, carrying the wire error code. */
export declare class NodeOpError extends Error {
    readonly nodeErrorCode: string;
    constructor(code: string, message: string, options?: {
        cause?: unknown;
    });
}
/** Default cap on the content held as a contextual-diff basis. */
export declare const DEFAULT_DIFF_BASIS_MAX_BYTES: number;
/** Metadata the protocol carries; mirrors `FsInfo` / `FsPathInfo`. */
export interface NodeFsInfo {
    version: string;
    type: 'file' | 'directory' | 'symlink' | 'other';
    size: number;
}
/** One directory entry; mirrors `FsDirEntry`. */
export interface NodeFsDirEntry {
    name: string;
    type: 'file' | 'directory' | 'symlink' | 'other';
    targetKey: string;
    displayPath: string;
    version?: string;
    size?: number;
}
/** Outcome of a guarded write; mirrors `FsWriteOutcome`. */
export interface NodeFsWriteOutcome {
    operation: 'create' | 'update';
    version: string;
    before: string | null;
    after: string;
}
/** Outcome of a literal edit; mirrors `FsEditOutcome`. */
export interface NodeFsEditOutcome {
    version: string;
    before: string;
    after: string;
}
/** A literal-replacement request; mirrors `FsEditRequest`. */
export interface NodeFsEditRequest {
    oldString: string;
    newString: string;
    replaceAll: boolean;
}
/** A guarded write intent; mirrors `FsWriteIntent`. */
export type NodeFsWriteIntent = {
    kind: 'createIfAbsent';
} | {
    kind: 'replaceIfVersion';
    version: string;
};
/** Outcome of a guarded delete; mirrors `FsDeleteOutcome`. */
export interface NodeFsDeleteOutcome {
    before: string | null;
}
/** Outcome of a move; mirrors `FsMoveOutcome`. */
export type NodeFsMoveOutcome = {
    sourceBefore: string | null;
    destination: NodeFsWriteOutcome;
    sourceDeleted: true;
} | {
    sourceBefore: string | null;
    destination: NodeFsWriteOutcome;
    sourceDeleted: false;
    sourceFailure: {
        code: string;
        message: string;
    };
};
/** One parsed hunk; mirrors `PatchHunk` in `@deepseek-ai/dsh-fs-patch`. */
export interface NodePatchHunk {
    lineNumber: number;
    context?: string;
    oldLines: string[];
    newLines: string[];
    isEndOfFile: boolean;
}
/**
 * Resolve a path into a stable target identity plus a display path.
 *
 * For an existing path this is a realpath, so two aliases (a symlink and its
 * target, `..` spellings, a case variant) collapse to ONE identity and therefore
 * share stale guards. For an absent path it realpaths the nearest existing
 * ancestor and appends the missing suffix, so identity stays stable across
 * creation — otherwise a guarded create could never match the observation taken
 * before the file existed.
 * @param cwd - base directory a relative `path` resolves against.
 * @param path - absolute or relative path; empty or whitespace-only is refused.
 * @returns the canonical display path and the realpath-derived target key.
 */
export declare function resolveTarget(cwd: string, path: string): Promise<{
    targetKey: string;
    displayPath: string;
}>;
/** Stat a target, or return undefined when it — or a parent — is absent. */
export declare function statTarget(targetKey: string): Promise<NodeFsInfo | undefined>;
/**
 * Stat a path without following a final symlink.
 *
 * Deliberately path-shaped rather than target-shaped: {@link resolveTarget}
 * follows symlinks to produce the identity normal reads and writes use, while
 * this lets a consumer reject the path itself before that follow happens. A
 * relative path resolves against `cwd` per the same rules.
 * @param path - the path to inspect.
 * @param cwd - base directory for a relative path.
 * @returns the entry's metadata, or undefined when absent.
 */
export declare function lstatPath(path: string, cwd: string): Promise<NodeFsInfo | undefined>;
/**
 * Read a whole regular text file, byte-for-byte.
 * @param targetKey - the resolved target.
 * @param displayPath - caller-facing path for error messages.
 * @returns the decoded content, with no line-ending normalization.
 */
export declare function readText(targetKey: string, displayPath: string): Promise<string>;
/**
 * Read a whole regular file as raw bytes under an inclusive cap.
 *
 * The cap is checked against the stat size before any content I/O, so an
 * oversized file is refused rather than buffered, and again after reading in
 * case the file grew in between.
 * @param targetKey - the resolved target.
 * @param displayPath - caller-facing path for error messages.
 * @param maxBytes - inclusive byte cap on the complete content.
 * @returns the raw content.
 */
export declare function readBytes(targetKey: string, displayPath: string, maxBytes: number): Promise<Uint8Array>;
/**
 * Read one bounded byte window `[offset, offset + length)` of a regular file.
 *
 * The window, not the file, is the bound: the handle is read in fixed-size
 * chunks starting at `offset`, so a window at the end of a huge file never
 * buffers the prefix it skipped. A window at or past EOF is empty.
 * @param targetKey - the resolved target.
 * @param displayPath - caller-facing path for error messages.
 * @param offset - 0-based first byte.
 * @param length - maximum byte count.
 * @returns the window's bytes.
 */
export declare function readByteRange(targetKey: string, displayPath: string, offset: number, length: number): Promise<Uint8Array>;
/**
 * List direct children of a directory in stable name order.
 *
 * Each child carries a resolved target (so follow-up operations need no second
 * resolve) and cheap metadata. Contents are never read. A child that vanishes
 * mid-listing is an error rather than a silently dropped entry, matching the
 * local backend.
 * @param targetKey - the resolved directory target.
 * @param displayPath - caller-facing path for error messages.
 * @returns one entry per direct child, sorted by name.
 */
export declare function listDir(targetKey: string, displayPath: string): Promise<NodeFsDirEntry[]>;
/**
 * Create or replace a file under an optional guard, checking the guard on the
 * node immediately before publication.
 * @param targetKey - the resolved target.
 * @param displayPath - caller-facing path for error messages.
 * @param content - the full new content.
 * @param expected - the guard, or undefined for an unconditional write.
 * @param diffBasisMaxBytes - cap on the content held as the `before` basis.
 * @returns the outcome, including the version the write produced.
 */
export declare function writeText(targetKey: string, displayPath: string, content: string, expected: NodeFsWriteIntent | undefined, diffBasisMaxBytes?: number): Promise<NodeFsWriteOutcome>;
/**
 * Create or replace one file from exact bytes; no text decoding, no diff basis.
 * @param targetKey - the resolved target.
 * @param displayPath - caller-facing path for error messages.
 * @param data - exact bytes to store.
 * @param expected - the guard, or undefined for an unconditional write.
 * @returns the operation and the version the write produced.
 */
export declare function writeBytes(targetKey: string, displayPath: string, data: Uint8Array, expected: NodeFsWriteIntent | undefined): Promise<{
    operation: 'create' | 'update';
    version: string;
}>;
/**
 * Apply a literal edit under an optional version guard.
 *
 * The guard is checked before matching so a stale read reports
 * `FS_STALE_VERSION` rather than `FS_EDIT_NOT_FOUND` — the caller needs to know
 * the file moved underneath them, not that their search text is now wrong.
 * @param targetKey - the resolved target.
 * @param displayPath - caller-facing path for error messages.
 * @param edit - the literal search/replace request.
 * @param expected - the version guard, or undefined for an unconditional edit.
 * @returns the outcome, including the version the edit produced.
 */
export declare function editText(targetKey: string, displayPath: string, edit: NodeFsEditRequest, expected: {
    version: string;
} | undefined): Promise<NodeFsEditOutcome>;
/**
 * Apply ordered hunks under an optional version guard.
 *
 * The guard runs before matching so a stale file reports `FS_STALE_VERSION`
 * rather than a mismatch, and an unmatched hunk reports `FS_PATCH_MISMATCH`.
 * @param targetKey - the resolved target.
 * @param displayPath - caller-facing path for error messages.
 * @param hunks - ordered settled hunks from the host.
 * @param expected - the version guard, or undefined.
 * @returns the outcome, including the LF-normalized text on both sides.
 */
export declare function patchText(targetKey: string, displayPath: string, hunks: readonly NodePatchHunk[], expected: {
    version: string;
} | undefined): Promise<NodeFsEditOutcome>;
/**
 * Remove a regular file under an optional version guard.
 * @param targetKey - the resolved file target.
 * @param displayPath - caller-facing path for error messages.
 * @param expected - the version guard, or undefined.
 * @param diffBasisMaxBytes - exclusive cap on the returned LF-normalized basis.
 * @returns the bounded removed content basis, or null.
 */
export declare function deleteFile(targetKey: string, displayPath: string, expected: {
    version: string;
} | undefined, diffBasisMaxBytes?: number): Promise<NodeFsDeleteOutcome>;
/**
 * Publish the source text (optionally patched) at the destination, then remove
 * the source. A destination that published while the source remains is a final
 * outcome with `sourceDeleted: false`, not a thrown failure.
 * @param sourceKey - the resolved source path.
 * @param sourceDisplay - caller-facing source path.
 * @param destinationKey - the resolved destination path.
 * @param destinationDisplay - caller-facing destination path.
 * @param options - optional hunks and source/destination guards.
 * @param diffBasisMaxBytes - exclusive cap on each returned text basis.
 * @returns the move outcome.
 */
export declare function moveFile(sourceKey: string, sourceDisplay: string, destinationKey: string, destinationDisplay: string, options: {
    hunks?: readonly NodePatchHunk[];
    expectedSource?: {
        version: string;
    };
    expectedDestination?: NodeFsWriteIntent;
}, diffBasisMaxBytes?: number): Promise<NodeFsMoveOutcome>;
/**
 * Whether `child` is `parent` or a descendant of it, by path arithmetic.
 *
 * Accepts canonical target keys, so both must come from {@link resolveTarget}.
 * `relative` returning a bare name, a non-`..` prefix, or an absolute path (a
 * different root on Windows) each decides a different case; the empty string is
 * the target itself.
 * @param parentKey - canonical directory path.
 * @param childKey - canonical candidate path.
 * @returns true when child is inside parent.
 */
export declare function containsPath(parentKey: string, childKey: string): boolean;
/** Re-exported so the agent can build file URLs from a target key. */
export { constants };
