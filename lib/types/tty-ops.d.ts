/**
 * The node's terminal core: real PTYs on the remote machine.
 *
 * A terminal is not a pipe with extra steps, and this module exists because the
 * difference is load-bearing. A program decides how to behave by asking whether
 * its stdin is a terminal — it colours output, line-buffers, enables job control,
 * and prompts for input only when the answer is yes. `child_process` cannot give
 * that answer, so a terminal opened over a pipe would run the user's shell in a
 * mode their shell does not use interactively, and interactive programs (editors,
 * pagers, anything reading a password) would not work at all.
 *
 * So the substrate is a real PTY, allocated by `node-pty`. That is a native
 * dependency, which this module treats as a deployment fact rather than a hard
 * requirement: the agent loads it lazily, and a machine without a usable
 * `node-pty` reports `tty.*` as unimplemented at registration instead of failing
 * at the first terminal. `fs.*` and `proc.*`, which the whole harness needs,
 * stay unaffected by a missing native build — the optional dependency protects
 * them from it.
 *
 * Signals are delivered to the terminal's FOREGROUND PROCESS GROUP rather than
 * the shell: Ctrl-C in a real terminal goes to whatever is running (a `grep`, an
 * editor), not to the shell that started it. The foreground group is read from
 * the OS by `@homebridge/node-pty-prebuilt-multiarch`-style inspection; where the
 * substrate cannot report it, this module falls back to pty-level signalling and
 * says so rather than inventing a group id.
 * @module dsh-remote-node-agent/tty-ops
 */
/** The PTY substrate, as much of it as this module uses. */
interface PtyProcess {
    readonly pid: number;
    onData(listener: (data: string) => void): {
        dispose(): void;
    };
    onExit(listener: (event: {
        exitCode: number;
        signal?: number;
    }) => void): {
        dispose(): void;
    };
    write(data: string): void;
    resize(cols: number, rows: number): void;
    kill(signal?: string): void;
}
interface PtyModule {
    spawn(file: string, args: string[] | string, options: {
        name?: string;
        cols?: number;
        rows?: number;
        cwd?: string;
        env?: Record<string, string | undefined>;
        encoding?: string | null;
    }): PtyProcess;
}
/**
 * Load `node-pty` once, remembering a failure so a machine without a usable
 * native build does not retry a failing load on every terminal.
 *
 * The package is resolved by name at RUNTIME rather than imported, and typed
 * here by hand. Two reasons, both about the optional dependency: a static
 * `import` would make the TypeScript build depend on a package CI deliberately
 * does not install, and it would turn "this machine has no PTY substrate" into
 * a module-resolution error at load time — which would take `fs.*` and `proc.*`
 * down with it, even though neither needs a terminal.
 * @returns the substrate, or undefined when this machine has none.
 */
export declare function loadPty(): PtyModule | undefined;
/** Whether this machine can open terminals at all. */
export declare function ptyAvailable(): boolean;
/** One live terminal session. */
export interface TtyHandle {
    readonly pid: number;
    readonly onData: (listener: (chunk: Buffer) => void) => void;
    readonly done: Promise<{
        exitCode: number | null;
        signal: string | null;
    }>;
    write(data: string): void;
    resize(rows: number, cols: number): void;
    signalForeground(signal: string): number;
    inspectActivity(): {
        state: 'idle' | 'busy' | 'unknown';
        revision: number;
    };
    terminate(): Promise<void>;
}
/**
 * Open one terminal session.
 * @param spec - argv, cwd, environment, and initial dimensions.
 * @returns the live handle.
 */
export declare function openTerminal(spec: {
    argv: readonly string[];
    cwd: string;
    env?: Record<string, string>;
    rows: number;
    cols: number;
    terminalType?: string;
    graceMs: number;
}): TtyHandle;
export {};
