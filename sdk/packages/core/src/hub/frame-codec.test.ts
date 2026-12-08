import { gzipSync } from "node:zlib";
import type { HubTransportFrame } from "@cline/shared";
import { describe, expect, it } from "vitest";
import {
	decodeHubFrameToString,
	decodeHubTransportFrame,
	encodeHubTransportFrame,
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
});
