/**
 * The `/node/v1` wire protocol shared by the harness host (registry owner) and
 * the node agent running on a remote machine.
 *
 * One WebSocket carries every logical stream, multiplexed by `streamId`.
 * Control frames are JSON text; payload frames are binary. The split is
 * deliberate: path and file bytes travel on the binary side so a remote path
 * never passes through a text channel where an encoding could reinterpret it.
 *
 * The frame vocabulary intentionally mirrors the shape the browser Remote mux
 * already uses (open / data / end / error / cancel, one `ready` opening item,
 * a generation number), so a reader who knows that transport recognizes this
 * one instead of learning a second set of rules.
 * @module dsh-remote-node/protocol
 */
/** Protocol version. A mismatch is refused rather than negotiated. */
export const NODE_PROTOCOL_VERSION = 1;
/** The upgrade path the owner registers and the agent dials. */
export const NODE_CHANNEL_PATH = '/node/v1';
/** Ping cadence in milliseconds before deployment override. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 2000;
/**
 * How long a refused-but-retryable agent waits before dialling again, in
 * milliseconds.
 *
 * A `busy` refusal means another connection holds the single slot and has not
 * been reaped yet, not that this one is unwelcome. The host frees that slot on
 * two events, and the agent cannot see either: a clean close (immediate), or
 * the heartbeat giving up on an unresponsive peer — one interval to send the
 * ping, another to terminate when no `pong` comes back, so up to
 * `2 × heartbeatIntervalMs`. Retrying sooner than that guarantees a second
 * refusal, which is how a restart turns into a refusal loop.
 *
 * The default assumes the default cadence. A deployment that raises
 * `heartbeatIntervalMs` should raise this to match: it is the one number on the
 * agent side that has to stay in step with the host's.
 */
export const DEFAULT_BUSY_RETRY_MS = 5000;
// ── payload frames ──────────────────────────────────────────────────────────
/**
 * Which logical channel a binary payload frame belongs to.
 *
 * A stream carries at most one payload channel, but the channel is named
 * explicitly rather than inferred from the operation because the two process
 * families disagree about direction: a `proc.*` stdin frame travels host→node
 * while its stdout travels node→host, and a reader must be able to tell a
 * process's stderr from its stdout without consulting the operation that opened
 * the stream. `opaque` is the channel for payload a caller interprets itself.
 */
export const PAYLOAD_KIND = {
    opaque: 0,
    stdout: 1,
    stderr: 2,
    stdin: 3,
    control: 4,
};
/**
 * The number assigned to an unknown kind, so a decoder can reject it rather
 * than silently treating a future channel as `opaque`.
 */
const KNOWN_KINDS = Object.values(PAYLOAD_KIND);
/**
 * Build one binary payload frame: a 4-byte big-endian stream id, a 1-byte kind,
 * then the bytes.
 *
 * The stream id is fixed-width so a frame can be routed without parsing the
 * payload, and the kind is a separate byte rather than a prefix on the payload
 * so a payload is never reinterpreted to find its own channel.
 * @param streamId - the logical stream this payload belongs to.
 * @param kind - the payload channel.
 * @param bytes - the payload.
 * @returns the frame to send as one binary WebSocket message.
 */
export function encodePayload(streamId, kind, bytes) {
    const frame = Buffer.allocUnsafe(5 + bytes.length);
    frame.writeUInt32BE(streamId, 0);
    frame.writeUInt8(PAYLOAD_KIND[kind], 4);
    frame.set(bytes, 5);
    return frame;
}
/**
 * Decode one binary payload frame.
 * @param frame - the received binary message.
 * @returns the stream id, channel, and payload; or undefined when the frame is
 *   too short or names a channel this protocol does not know.
 */
export function decodePayload(frame) {
    if (frame.length < 5)
        return undefined;
    const view = Buffer.isBuffer(frame) ? frame : Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
    const kindCode = view.readUInt8(4);
    if (!KNOWN_KINDS.includes(kindCode))
        return undefined;
    const kind = Object.keys(PAYLOAD_KIND)
        .find((name) => PAYLOAD_KIND[name] === kindCode);
    return { streamId: view.readUInt32BE(0), kind, bytes: view.subarray(5) };
}
/** Operation family, so a host can fail early against `capabilities`. */
export function operationFamily(op) {
    if (op.startsWith('fs.'))
        return 'fs';
    if (op.startsWith('proc.'))
        return 'proc';
    return 'tty';
}
// ── frames on the wire ──────────────────────────────────────────────────────
/**
 * Encode a control frame. Binary payloads never go through here.
 * @param frame - the control frame to encode.
 * @returns the JSON text sent as one text frame.
 */
export function encodeControl(frame) {
    return JSON.stringify(frame);
}
/**
 * Decode one text frame into a control frame, or `undefined` when the text is
 * not a well-formed frame of this protocol. Callers treat `undefined` as a
 * protocol fault and close the connection; a malformed peer is not something
 * this transport tries to recover from.
 *
 * The result is the full union: direction is checked separately with
 * {@link isHostFrame} or {@link isAgentFrame}, because a peer that sends a
 * frame only its counterpart may send is confused and must be closed, not
 * accommodated.
 * @param text - the received text frame.
 * @returns the decoded frame, or undefined when it is not one.
 */
export function decodeControl(text) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null)
        return undefined;
    const type = parsed.type;
    if (typeof type !== 'string')
        return undefined;
    return parsed;
}
const HOST_FRAME_TYPES = new Set(['ready', 'refused', 'op.open', 'op.cancel', 'ping']);
const AGENT_FRAME_TYPES = new Set(['hello', 'op.end', 'op.error', 'op.payloadEnd', 'pong']);
/**
 * Whether a decoded frame is one only the host may send.
 * @param frame - a decoded frame.
 * @returns true when the frame belongs to the host direction.
 */
export function isHostFrame(frame) {
    return HOST_FRAME_TYPES.has(frame.type);
}
/**
 * Whether a decoded frame is one only an agent may send.
 * @param frame - a decoded frame.
 * @returns true when the frame belongs to the agent direction.
 */
export function isAgentFrame(frame) {
    return AGENT_FRAME_TYPES.has(frame.type);
}
