// Wire-contract tests for the system-as-user fallback on OpenAI-compatible
// providers, exercised through the real `@ai-sdk/openai-compatible` adapter
// with a stubbed fetch so the assertions cover exactly what an endpoint
// receives. Some third-party gateways silently drop the `system` message
// while translating the OpenAI wire format to their backend's native format
// (verified with a marker round-trip test: the model never sees the system
// prompt, while the same content placed in a user message is delivered), so
// the vendor merges the system prompt into the first user message, wrapped
// in [SYSTEM INSTRUCTIONS] markers.
import type { GatewayStreamRequest } from "@cline/shared";
import { describe, expect, it } from "vitest";
import { createGateway } from "../gateway";
import { mergeSystemIntoFirstUserMessage } from "./openai-compatible";

const PROVIDER_ID = "nvidia";

async function wireBody(input: {
	systemPrompt?: string;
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
	const request: GatewayStreamRequest = {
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
		...(input.systemPrompt !== undefined
			? { systemPrompt: input.systemPrompt }
			: {}),
	};
	for await (const _event of await gateway.stream(request)) {
		// drain
	}
	if (!body) {
		throw new Error("the stubbed fetch was never called");
	}
	return body;
}

type WireMessage = { role: unknown; content: unknown };

function wireMessages(body: Record<string, unknown>): WireMessage[] {
	return body.messages as WireMessage[];
}

function messageText(message: WireMessage): string {
	if (typeof message.content === "string") {
		return message.content;
	}
	if (!Array.isArray(message.content)) {
		return "";
	}
	return message.content
		.map((part) =>
			part && typeof part === "object" && typeof part.text === "string"
				? part.text
				: "",
		)
		.join("\n");
}

describe("OpenAI-compatible system-as-user fallback (wire)", () => {
	it("merges the system prompt into the first user message with markers", async () => {
		const body = await wireBody({ systemPrompt: "You are the agent." });
		const messages = wireMessages(body);
		expect(messages.some((m) => m.role === "system")).toBe(false);
		expect(messages[0].role).toBe("user");
		const text = messageText(messages[0]);
		expect(text).toContain("[SYSTEM INSTRUCTIONS]");
		expect(text).toContain("You are the agent.");
		expect(text).toContain("[/SYSTEM INSTRUCTIONS]");
		expect(text).toContain("hi");
	});

	it("leaves bodies without a system message untouched", async () => {
		const body = await wireBody({});
		const messages = wireMessages(body);
		expect(messages.some((m) => m.role === "system")).toBe(false);
		const text = messageText(messages[0]);
		expect(text).not.toContain("[SYSTEM INSTRUCTIONS]");
		expect(text).toContain("hi");
	});
});

describe("mergeSystemIntoFirstUserMessage (unit)", () => {
	it("promotes the system block to a leading user turn when no user message exists", () => {
		const body = mergeSystemIntoFirstUserMessage({
			model: "m",
			messages: [
				{ role: "system", content: "be brief" },
				{ role: "assistant", content: "ok" },
			],
		});
		const messages = body.messages as WireMessage[];
		expect(messages[0]).toEqual({
			role: "user",
			content: "[SYSTEM INSTRUCTIONS]\nbe brief\n[/SYSTEM INSTRUCTIONS]",
		});
		expect(messages[1].role).toBe("assistant");
	});

	it("treats developer-role system messages the same way", () => {
		const body = mergeSystemIntoFirstUserMessage({
			messages: [
				{ role: "developer", content: "dev rule" },
				{ role: "user", content: "question" },
			],
		});
		const messages = body.messages as WireMessage[];
		expect(messages[0].role).toBe("user");
		const text = messageText(messages[0]);
		expect(text).toContain("dev rule");
		expect(text).toContain("question");
	});

	it("prepends a text part when the first user message has parts", () => {
		const body = mergeSystemIntoFirstUserMessage({
			messages: [
				{ role: "system", content: "sys" },
				{
					role: "user",
					content: [
						{ type: "text", text: "part one" },
						{ type: "image_url", image_url: { url: "data:" } },
					],
				},
			],
		});
		const first = (body.messages as WireMessage[])[0];
		expect(Array.isArray(first.content)).toBe(true);
		const parts = first.content as Array<Record<string, unknown>>;
		expect(parts[0].type).toBe("text");
		expect(parts[0].text).toContain("[SYSTEM INSTRUCTIONS]");
		expect(parts[1].type).toBe("text");
		expect(parts[2].type).toBe("image_url");
	});

	it("returns the body unchanged without system messages", () => {
		const body = { model: "m", messages: [{ role: "user", content: "hi" }] };
		expect(mergeSystemIntoFirstUserMessage(body)).toBe(body);
	});
});
