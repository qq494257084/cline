import { gunzipSync, gzipSync } from "node:zlib";
import type { HubTransportFrame } from "@cline/shared";

/**
 * Transport-frame codec shared by the hub client and the hub server.
 *
 * Bun's WebSocket implementation (both the runtime's native server sockets
 * and its `ws`-library compatibility layer) drops the connection when a
 * single inbound message exceeds ~16 MiB — `ws`'s `maxPayload` option is not
 * honored. A long agent conversation serializes to far more than that, so
 * every prompt sent to a hub-hosted session died as
 * "Hub connection closed (code=1006, reason=Connection ended)" once the
 * transcript crossed the threshold.
 *
 * Frames larger than {@link COMPRESS_THRESHOLD_BYTES} are therefore sent as
 * gzip-compressed binary frames with a one-byte prefix marking the encoding.
 * Conversation JSON compresses roughly 10x, which keeps every real frame well
 * under the 16 MiB ceiling. The receiving side always understands both plain
 * string frames and compressed frames, so mixed old/new clients and servers
 * interoperate: an old client's string frames still parse, and this client
 * only compresses what it sends itself.
 *
 * Only client→server traffic is compressed today: the reverse direction has
 * no known limit (Bun's client-side receive handles 32MB+ frames), and the
 * server-side send path keeps its string-only interface.
 */

const COMPRESSED_FRAME_PREFIX = 0x01;
const COMPRESS_THRESHOLD_BYTES = 4 * 1024 * 1024;

function unwrapSocketData(data: unknown): string | Buffer {
	if (typeof data === "string") {
		return data;
	}
	if (data instanceof Uint8Array) {
		return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	}
	if (data instanceof ArrayBuffer) {
		return Buffer.from(data);
	}
	if (Array.isArray(data)) {
		return Buffer.concat(data.map((chunk) => Buffer.from(chunk)));
	}
	if (
		data &&
		typeof data === "object" &&
		"data" in data &&
		(data as { data?: unknown }).data !== undefined
	) {
		return unwrapSocketData((data as { data?: unknown }).data);
	}
	return String(data);
}

/**
 * Serialize a transport frame, compressing it into a prefixed binary frame
 * when the JSON encoding exceeds the compression threshold.
 */
export function encodeHubTransportFrame(
	frame: HubTransportFrame,
): string | Uint8Array {
	const json = JSON.stringify(frame);
	if (Buffer.byteLength(json) < COMPRESS_THRESHOLD_BYTES) {
		return json;
	}
	const compressed = gzipSync(Buffer.from(json, "utf8"));
	const out = Buffer.alloc(1 + compressed.length);
	out[0] = COMPRESSED_FRAME_PREFIX;
	compressed.copy(out, 1);
	return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/**
 * Decode an inbound socket message into the JSON text of a transport frame,
 * decompressing prefixed binary frames. Plain string frames pass through
 * unchanged; binary frames without the compression prefix fall back to
 * UTF-8 decoding (the pre-compression behavior).
 */
export function decodeHubFrameToString(data: unknown): string {
	const unwrapped = unwrapSocketData(data);
	if (typeof unwrapped === "string") {
		return unwrapped;
	}
	if (unwrapped.length > 0 && unwrapped[0] === COMPRESSED_FRAME_PREFIX) {
		return gunzipSync(unwrapped.subarray(1)).toString("utf8");
	}
	return unwrapped.toString("utf8");
}

/** Decode and parse an inbound socket message into a transport frame. */
export function decodeHubTransportFrame(data: unknown): HubTransportFrame {
	return JSON.parse(decodeHubFrameToString(data)) as HubTransportFrame;
}
