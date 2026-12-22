import { gzipSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import type { HubTransportFrame } from "@cline/shared";
import { describe, expect, it } from "vitest";
import {
	decodeHubFrameToString,
	decodeHubTransportFrame,
	encodeHubTransportFrame,
	encodeHubTransportFrameChunks,
	encodedHubFrameByteLength,
	HubFrameReassembler,
	MAX_HUB_FRAME_BYTES,
} from "./frame-codec";

const smallFrame: HubTransportFrame = {
	kind: "command",
	envelope: {
		version: "v1",
		command: "session.list",
		requestId: "hubreq_1",
		clientId: "core-test",
		payload: {},
	},
};

function bigFrame(minBytes: number): HubTransportFrame {
	return {
		kind: "command",
		envelope: {
			version: "v1",
			command: "run.start",
			requestId: "hubreq_big",
			clientId: "core-test",
			payload: { pad: "A".repeat(minBytes) },
		},
	};
}

/**
 * Random bytes base64-encoded stay large after gzip, so they force the
 * fragmentation path (a repeated-byte pad compresses away to almost nothing).
 */
function incompressibleFrame(randomBytesLen: number): HubTransportFrame {
	return {
		kind: "command",
		envelope: {
			version: "v1",
			command: "run.start",
			requestId: "hubreq_frag",
			clientId: "core-test",
			payload: { pad: randomBytes(randomBytesLen).toString("base64") },
		},
	};
}

describe("frame-codec", () => {
	it("leaves small frames as plain strings", () => {
		const encoded = encodeHubTransportFrame(smallFrame);
		expect(typeof encoded).toBe("string");
	});

	it("compresses large frames into prefixed binary frames", () => {
		const encoded = encodeHubTransportFrame(bigFrame(5 * 1024 * 1024));
		expect(encoded).toBeInstanceOf(Uint8Array);
		expect((encoded as Uint8Array)[0]).toBe(0x01);
		// A run of identical bytes compresses extremely well.
		expect((encoded as Uint8Array).byteLength).toBeLessThan(1024 * 1024);
	});

	it("round-trips a compressed frame through decode", () => {
		const frame = bigFrame(5 * 1024 * 1024);
		const decoded = decodeHubTransportFrame(encodeHubTransportFrame(frame));
		expect(decoded).toEqual(frame);
	});

	it("round-trips a small string frame through decode", () => {
		expect(
			decodeHubTransportFrame(encodeHubTransportFrame(smallFrame)),
		).toEqual(smallFrame);
	});

	it("passes plain string frames through unchanged", () => {
		const json = JSON.stringify(smallFrame);
		expect(decodeHubFrameToString(json)).toBe(json);
	});

	it("decodes a compressed binary frame built by hand", () => {
		const json = JSON.stringify(smallFrame);
		const compressed = gzipSync(Buffer.from(json, "utf8"));
		const framed = Buffer.concat([Buffer.from([0x01]), compressed]);
		expect(decodeHubFrameToString(new Uint8Array(framed))).toBe(json);
	});

	it("decodes a compressed frame delivered as ArrayBuffer and chunk array", () => {
		const json = JSON.stringify(smallFrame);
		const compressed = gzipSync(Buffer.from(json, "utf8"));
		const framed = Buffer.concat([Buffer.from([0x01]), compressed]);
		expect(
			decodeHubFrameToString(
				framed.buffer.slice(
					framed.byteOffset,
					framed.byteOffset + framed.byteLength,
				),
			),
		).toBe(json);
		expect(
			decodeHubFrameToString([
				new Uint8Array(framed.slice(0, 10)),
				new Uint8Array(framed.slice(10)),
			]),
		).toBe(json);
	});

	it("falls back to UTF-8 for binary frames without the compression prefix", () => {
		expect(decodeHubFrameToString(Buffer.from('{"kind":"reply"}'))).toBe(
			'{"kind":"reply"}',
		);
	});

	it("unwraps MessageEvent-shaped data", () => {
		const json = JSON.stringify(smallFrame);
		expect(decodeHubFrameToString({ data: json })).toBe(json);
	});

	it("measures encoded byte length for string and binary frames", () => {
		const stringEncoded = encodeHubTransportFrame(smallFrame);
		expect(encodedHubFrameByteLength(stringEncoded)).toBe(
			Buffer.byteLength(JSON.stringify(smallFrame), "utf8"),
		);
		const binaryEncoded = encodeHubTransportFrame(
			bigFrame(5 * 1024 * 1024),
		) as Uint8Array;
		expect(encodedHubFrameByteLength(binaryEncoded)).toBe(
			binaryEncoded.byteLength,
		);
	});

	it("keeps the send ceiling safely under Bun's ~16 MiB inbound limit", () => {
		expect(MAX_HUB_FRAME_BYTES).toBeLessThan(16 * 1024 * 1024);
		expect(MAX_HUB_FRAME_BYTES).toBeGreaterThan(4 * 1024 * 1024);
	});

	it("does not fragment frames under the chunk threshold", () => {
		expect(encodeHubTransportFrameChunks(smallFrame)).toHaveLength(1);
		expect(typeof encodeHubTransportFrameChunks(smallFrame)[0]).toBe("string");
	});

	it("fragments an incompressible oversized frame into sub-limit parts", () => {
		const chunks = encodeHubTransportFrameChunks(
			incompressibleFrame(6 * 1024 * 1024),
		);
		expect(chunks.length).toBeGreaterThan(1);
		for (const chunk of chunks) {
			expect(chunk).toBeInstanceOf(Uint8Array);
			expect((chunk as Uint8Array)[0]).toBe(0x02);
			expect((chunk as Uint8Array).byteLength).toBeLessThan(
				16 * 1024 * 1024,
			);
		}
	});

	it("reassembles fragmented frames losslessly", () => {
		const frame = incompressibleFrame(6 * 1024 * 1024);
		const chunks = encodeHubTransportFrameChunks(frame);
		const reassembler = new HubFrameReassembler();
		let decoded: string | undefined;
		for (const chunk of chunks) {
			const result = reassembler.push(chunk);
			if (result !== undefined) {
				decoded = result;
			}
		}
		expect(decoded).toBeDefined();
		expect(JSON.parse(decoded as string)).toEqual(frame);
	});

	it("returns undefined until every fragment of a frame arrives", () => {
		const chunks = encodeHubTransportFrameChunks(
			incompressibleFrame(6 * 1024 * 1024),
		);
		const reassembler = new HubFrameReassembler();
		for (let i = 0; i < chunks.length - 1; i++) {
			expect(reassembler.push(chunks[i])).toBeUndefined();
		}
		expect(reassembler.push(chunks[chunks.length - 1])).toBeDefined();
	});

	it("passes plain string frames straight through the reassembler", () => {
		const json = JSON.stringify(smallFrame);
		expect(new HubFrameReassembler().push(json)).toBe(json);
	});
});
