// Wire-contract tests for tool JSON-Schema normalization on OpenAI-compatible
// providers, exercised through the real `@ai-sdk/openai-compatible` adapter
// with a stubbed fetch so the assertions cover exactly what an endpoint
// receives. Gemini-backed OpenAI-compatible endpoints reject two union
// spellings with proto parse errors ("Unknown name \"type\" ... Proto field is
// not repeating, cannot start list") and numeric const unions with enum type
// errors, so the vendor rewrites tool parameters into the backend-agnostic
// subset before the request leaves the process.
import type { GatewayStreamRequest } from "@cline/shared";
import { describe, expect, it } from "vitest";
import { createGateway } from "../gateway";
import { sanitizeToolSchemaForWire } from "./openai-compatible";

const PROVIDER_ID = "nvidia";

async function wireToolsBody(input: {
	tools: NonNullable<GatewayStreamRequest["tools"]>;
}): Promise<Record<string, unknown>> {
	let body: Record<string, unknown> | undefined;
	const fetchStub = (async (_input: unknown, init?: RequestInit) => {
		body = JSON.parse((init?.body as string) ?? "{}");
		return new Response(JSON.stringify({ error: { message: "stub" } }), {
			status: 400,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
	const gateway = createGateway({
		providerConfigs: [
			{
				providerId: PROVIDER_ID,
				apiKey: "test-key",
				fetch: fetchStub,
				models: [{ id: "test-model", name: "test-model" }],
			},
		],
	});
	for await (const _event of await gateway.stream({
		providerId: PROVIDER_ID,
		modelId: "test-model",
		maxTokens: 16,
		messages: [
			{
				id: "m1",
				role: "user",
				content: [{ type: "text", text: "hi" }],
				createdAt: 0,
			},
		],
		tools: input.tools,
	})) {
		// drain
	}
	if (!body) {
		throw new Error("the stubbed fetch was never called");
	}
	return body;
}

type WireTool = {
	function: { parameters: Record<string, unknown> };
};

function wireTools(body: Record<string, unknown>): WireTool[] {
	return body.tools as WireTool[];
}

describe("OpenAI-compatible tool schema wire normalization", () => {
	it("collapses short nullable type arrays into the base type", async () => {
		const body = await wireToolsBody({
			tools: [
				{
					name: "tool_a",
					description: "a",
					inputSchema: {
						type: "object",
						properties: {
							a: { type: ["string", "null"] },
							b: { type: ["integer", "null"] },
						},
						required: [],
					},
				},
			],
		});
		const properties = wireTools(body)[0].function.parameters
			.properties as Record<string, Record<string, unknown>>;
		expect(properties.a.type).toBe("string");
		expect(properties.b.type).toBe("integer");
	});

	it("keeps multi-type arrays as an explicit anyOf", async () => {
		const body = await wireToolsBody({
			tools: [
				{
					name: "tool_a",
					description: "a",
					inputSchema: {
						type: "object",
						properties: {
							a: { type: ["string", "number"] },
						},
						required: [],
					},
				},
			],
		});
		const properties = wireTools(body)[0].function.parameters
			.properties as Record<string, Record<string, unknown>>;
		expect(properties.a.type).toBeUndefined();
		expect(properties.a.anyOf).toEqual([
			{ type: "string" },
			{ type: "number" },
		]);
	});

	it("merges anyOf-with-null into the base schema and keeps siblings", async () => {
		const body = await wireToolsBody({
			tools: [
				{
					name: "tool_a",
					description: "a",
					inputSchema: {
						type: "object",
						properties: {
							old_text: {
								description: "Exact text to replace",
								anyOf: [
									{ type: "string" },
									{ type: "null" },
								],
							},
							start_line: {
								description: "Optional start line",
								anyOf: [
									{
										type: "integer",
										minimum: 1,
									},
									{ type: "null" },
								],
							},
						},
						required: [],
					},
				},
			],
		});
		const properties = wireTools(body)[0].function.parameters
			.properties as Record<string, Record<string, unknown>>;
		expect(properties.old_text).toEqual({
			description: "Exact text to replace",
			type: "string",
		});
		expect(properties.start_line).toEqual({
			description: "Optional start line",
			type: "integer",
			minimum: 1,
		});
	});

	it("rewrites numeric const unions as an integer range", async () => {
		const body = await wireToolsBody({
			tools: [
				{
					name: "tool_a",
					description: "a",
					inputSchema: {
						type: "object",
						properties: {
							priority: {
								anyOf: [
									{ const: 0 },
									{ const: 1 },
									{ const: 2 },
									{ const: 3 },
								],
							},
						},
						required: [],
					},
				},
			],
		});
		const properties = wireTools(body)[0].function.parameters
			.properties as Record<string, Record<string, unknown>>;
		expect(properties.priority).toEqual({
			type: "integer",
			minimum: 0,
			maximum: 3,
		});
	});

	it("normalizes nested properties and array items", async () => {
		const body = await wireToolsBody({
			tools: [
				{
					name: "read_files",
					description: "read",
					inputSchema: {
						type: "object",
						properties: {
							files: {
								type: "array",
								items: {
									type: "object",
									properties: {
										path: { type: "string" },
										start_line: {
											anyOf: [
												{ type: "integer" },
												{ type: "null" },
											],
										},
									},
									required: ["path"],
								},
							},
						},
						required: ["files"],
					},
				},
			],
		});
		const files = (wireTools(body)[0].function.parameters.properties as Record<
			string,
			Record<string, unknown>
		>).files as Record<string, unknown>;
		const items = files.items as Record<string, unknown>;
		const itemProperties = items.properties as Record<
			string,
			Record<string, unknown>
		>;
		expect(itemProperties.start_line).toEqual({ type: "integer" });
		expect(itemProperties.path).toEqual({ type: "string" });
		expect(items.required).toEqual(["path"]);
	});

	it("leaves unions without null branches untouched", async () => {
		const union = {
			anyOf: [
				{ type: "object", properties: { x: { type: "string" } } },
				{ type: "object", properties: { y: { type: "string" } } },
			],
		};
		const body = await wireToolsBody({
			tools: [
				{
					name: "tool_a",
					description: "a",
					inputSchema: {
						type: "object",
						properties: { choice: union },
						required: [],
					},
				},
			],
		});
		const properties = wireTools(body)[0].function.parameters
			.properties as Record<string, Record<string, unknown>>;
		expect(properties.choice).toEqual(union);
	});

	it("sanitizes a schema object directly", () => {
		const sanitized = sanitizeToolSchemaForWire({
			type: "object",
			properties: { a: { type: ["string", "null"] } },
			required: [],
		}) as Record<string, unknown>;
		const properties = sanitized.properties as Record<
			string,
			Record<string, unknown>
		>;
		expect(properties.a.type).toBe("string");
	});
});
