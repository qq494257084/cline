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

/**
 * Fragmentation. gzip only buys ~10x, so an incompressible or genuinely huge
 * payload can still exceed Bun's ~16 MiB per-message ceiling after compression.
 * Rather than drop the connection (which killed whole sessions), any encoded
 * frame larger than {@link FRAGMENT_CHUNK_BYTES} is split into ordered,
 * sub-limit binary fragments the receiving side reassembles before decoding.
 * Fragment layout: prefix(1) | streamId(4) | index(4) | total(4) | chunk.
 */
const FRAGMENT_PREFIX = 0x02;
const FRAGMENT_CHUNK_BYTES = 4 * 1024 * 1024;
const FRAGMENT_HEADER_BYTES = 13;

/**
 * Bun's WebSocket drops a connection when a single inbound message exceeds
 * ~16 MiB, and it does so *before* the receiving side ever sees the frame (the
 * server closes with reason "Received too big message", the client only sees
 * code=1006 "Connection ended"). gzip buys roughly 10x of headroom, but an
 * incompressible payload (base64/binary tool output) or a sufficiently large
 * frame still crosses the ceiling — and sending one guarantees a 1006 close
 * plus a reconnect loop that resends the same oversized frame forever.
 *
 * The client therefore fails fast below the limit rather than handing Bun a
 * frame it will reject. Kept a MiB under the observed ceiling for
 * framing/header headroom.
 */
export const MAX_HUB_FRAME_BYTES = 15 * 1024 * 1024;

/**
 * Byte length of an encoded transport frame: UTF-8 length for a plain string
 * frame, or the raw length for a compressed binary frame.
 */
export function encodedHubFrameByteLength(
	encoded: string | Uint8Array,
): number {
	return typeof encoded === "string"
		? Buffer.byteLength(encoded, "utf8")
		: encoded.byteLength;
}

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

let fragmentStreamCounter = 0;
function nextFragmentStreamId(): number {
	fragmentStreamCounter = (fragmentStreamCounter + 1) % 0xffffffff;
	return fragmentStreamCounter;
}

function fragmentEncodedBytes(bytes: Buffer): Uint8Array[] {
	const streamId = nextFragmentStreamId();
	const total = Math.ceil(bytes.byteLength / FRAGMENT_CHUNK_BYTES);
	const fragments: Uint8Array[] = [];
	for (let index = 0; index < total; index++) {
		const slice = bytes.subarray(
			index * FRAGMENT_CHUNK_BYTES,
			(index + 1) * FRAGMENT_CHUNK_BYTES,
		);
		const header = Buffer.alloc(FRAGMENT_HEADER_BYTES);
		header[0] = FRAGMENT_PREFIX;
		header.writeUInt32BE(streamId, 1);
		header.writeUInt32BE(index, 5);
		header.writeUInt32BE(total, 9);
		fragments.push(
			new Uint8Array(Buffer.concat([header, Buffer.from(slice)])),
		);
	}
	return fragments;
}

/**
 * Encode a frame into one or more socket messages. Small frames are returned as
 * a single plain/compressed message (unchanged behavior); frames whose encoded
 * size exceeds {@link FRAGMENT_CHUNK_BYTES} are split into ordered fragments
 * that each stay well under Bun's ~16 MiB inbound limit. Feed every message to
 * a {@link HubFrameReassembler} on the receiving side.
 */
export function encodeHubTransportFrameChunks(
	frame: HubTransportFrame,
): (string | Uint8Array)[] {
	const encoded = encodeHubTransportFrame(frame);
	if (encodedHubFrameByteLength(encoded) <= FRAGMENT_CHUNK_BYTES) {
		return [encoded];
	}
	const bytes =
		typeof encoded === "string"
			? Buffer.from(encoded, "utf8")
			: Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength);
	return fragmentEncodedBytes(bytes);
}

/**
 * Reassembles inbound socket messages into complete transport-frame JSON.
 * Plain string frames and single compressed frames pass straight through;
 * fragments are buffered per streamId and decoded once all parts arrive.
 * Returns undefined while a fragmented frame is still incomplete. One instance
 * must be used per socket (fragment order is guaranteed per connection).
 */
export class HubFrameReassembler {
	private readonly pending = new Map<
		number,
		{ total: number; parts: Buffer[]; received: number }
	>();

	push(data: unknown): string | undefined {
		const unwrapped = unwrapSocketData(data);
		if (typeof unwrapped === "string") {
			return unwrapped;
		}
		const buf = unwrapped;
		if (buf.length >= FRAGMENT_HEADER_BYTES && buf[0] === FRAGMENT_PREFIX) {
			const streamId = buf.readUInt32BE(1);
			const index = buf.readUInt32BE(5);
			const total = buf.readUInt32BE(9);
			let entry = this.pending.get(streamId);
			if (!entry || entry.total !== total) {
				entry = { total, parts: new Array<Buffer>(total), received: 0 };
				this.pending.set(streamId, entry);
			}
			if (index >= 0 && index < total && !entry.parts[index]) {
				entry.parts[index] = Buffer.from(buf.subarray(FRAGMENT_HEADER_BYTES));
				entry.received += 1;
			}
			if (entry.received >= entry.total) {
				this.pending.delete(streamId);
				return decodeHubFrameToString(Buffer.concat(entry.parts));
			}
			return undefined;
		}
		return decodeHubFrameToString(buf);
	}
}
