import { createGateway } from "@ai-sdk/gateway";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type {
	GatewayProviderContext,
	GatewayResolvedProviderConfig,
} from "@cline/shared";
import { modelProducesImages } from "@cline/shared";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { wrapLanguageModel } from "ai";
import { ensureFetch, resolveApiKey } from "../http";
import { splitToolImagesMiddleware } from "../middleware/split-tool-images";
import { isOpenAIReasoningEraModelId } from "../model-facts";
import type { ProviderFactoryResult } from "./types";

type FetchInput = Parameters<typeof fetch>[0];
type FetchWithOptionalPreconnect = typeof fetch & {
	preconnect?: (...args: unknown[]) => unknown;
};

function trimTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 47) {
		end -= 1;
	}
	return value.slice(0, end);
}

function readAzureApiVersion(
	config: GatewayResolvedProviderConfig,
): string | undefined {
	const apiVersion = config.options?.apiVersion;
	if (typeof apiVersion !== "string") {
		return undefined;
	}
	const trimmed = apiVersion.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function shouldAddAzureApiVersion(url: URL): boolean {
	return (
		url.pathname.startsWith("/openai/deployments/") &&
		!url.searchParams.has("api-version")
	);
}

function withAzureApiVersion(
	input: FetchInput,
	apiVersion: string,
): FetchInput {
	let url: URL;
	try {
		url = new URL(input instanceof Request ? input.url : input.toString());
	} catch {
		return input;
	}
	if (!shouldAddAzureApiVersion(url)) {
		return input;
	}
	url.searchParams.set("api-version", apiVersion);
	if (input instanceof Request) {
		return new Request(url.toString(), input);
	}
	return (typeof input === "string" ? url.toString() : url) as FetchInput;
}

function createAzureApiVersionFetch(
	config: GatewayResolvedProviderConfig,
): typeof fetch | undefined {
	const apiVersion = readAzureApiVersion(config);
	if (!apiVersion) {
		return config.fetch;
	}
	const baseFetch = config.fetch ?? globalThis.fetch;
	if (!baseFetch) {
		return config.fetch;
	}
	const azureFetch = ((input, init) =>
		baseFetch(withAzureApiVersion(input, apiVersion), init)) as typeof fetch;
	const baseFetchWithPreconnect = baseFetch as FetchWithOptionalPreconnect;
	(azureFetch as FetchWithOptionalPreconnect).preconnect =
		typeof baseFetchWithPreconnect.preconnect === "function"
			? baseFetchWithPreconnect.preconnect.bind(baseFetch)
			: () => undefined;
	return azureFetch;
}

type ResponseErrorHandler = (response: Response) => Promise<void> | void;

function resolveVercelGatewayImageBaseUrl(
	baseUrl: string | undefined,
): string | undefined {
	if (!baseUrl) return undefined;
	try {
		const url = new URL(baseUrl);
		if (
			url.hostname === "ai-gateway.vercel.sh" &&
			trimTrailingSlashes(url.pathname) === "/v1"
		) {
			// The provider's generic OpenAI-compatible endpoint is not the AI SDK
			// Gateway endpoint. Let @ai-sdk/gateway select its current versioned
			// `/ai` base instead of producing `/v1/image-model`.
			return undefined;
		}
		return trimTrailingSlashes(url.toString());
	} catch {
		return baseUrl;
	}
}

function readResponseErrorHandler(
	config: GatewayResolvedProviderConfig,
): ResponseErrorHandler | undefined {
	const handler = config.options?.onResponseError;
	return typeof handler === "function"
		? (handler as ResponseErrorHandler)
		: undefined;
}

function createResponseErrorFetch(input: {
	fetch: typeof fetch;
	onResponseError: ResponseErrorHandler;
}): typeof fetch {
	const responseErrorFetch = (async (requestInput, init) => {
		const response = await input.fetch(requestInput, init);

		await input.onResponseError(response);

		return response;
	}) as typeof fetch;

	const baseFetchWithPreconnect = input.fetch as FetchWithOptionalPreconnect;
	(responseErrorFetch as FetchWithOptionalPreconnect).preconnect =
		typeof baseFetchWithPreconnect.preconnect === "function"
			? baseFetchWithPreconnect.preconnect.bind(input.fetch)
			: () => undefined;
	return responseErrorFetch;
}

/**
 * OpenAI's chat-completions API rejects `max_tokens` for reasoning-era
 * models ("Unsupported parameter: 'max_tokens' is not supported with this
 * model. Use 'max_completion_tokens' instead."). Rename the parameter only
 * for model ids that require it: OpenAI, Azure OpenAI, and the major
 * OpenAI-compatible gateways (OpenRouter, LiteLLM) all accept
 * `max_completion_tokens`, while older third-party servers that only know
 * `max_tokens` do not serve o-series/gpt-5 model ids — so every other
 * request keeps its exact current wire format.
 */
export function withMaxCompletionTokensForReasoningModels(
	body: Record<string, unknown>,
): Record<string, unknown> {
	const { max_tokens: maxTokens, ...rest } = body;
	if (
		maxTokens == null ||
		typeof body.model !== "string" ||
		!isOpenAIReasoningEraModelId(body.model)
	) {
		return body;
	}
	return {
		...rest,
		// Keep an explicit `max_completion_tokens` passed via provider
		// options passthrough if one is already present.
		max_completion_tokens: rest.max_completion_tokens ?? maxTokens,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * DashScope (Alibaba Qwen) controls hybrid thinking with its own `enable_thinking`
 * / `thinking_budget` request fields, not the OpenAI-standard `reasoning_effort`
 * the gateway emits. Translate the portable level into Qwen's wire shape for
 * qwen model ids, and strip `reasoning_effort` so the endpoint never receives a
 * parameter it does not accept. Non-qwen models and requests without a
 * reasoning level pass through untouched.
 */
const QWEN_THINKING_BUDGET_BY_EFFORT: Record<string, number> = {
	low: 1024,
	medium: 4096,
	high: 8192,
	xhigh: 16384,
};

export function withQwenThinkingControl(
	body: Record<string, unknown>,
): Record<string, unknown> {
	if (
		typeof body.model !== "string" ||
		!/^qwen/i.test(body.model) ||
		typeof body.reasoning_effort !== "string"
	) {
		return body;
	}
	const { reasoning_effort: effort, ...rest } = body;
	if (effort === "none") {
		return { ...rest, enable_thinking: false };
	}
	const budget = QWEN_THINKING_BUDGET_BY_EFFORT[effort];
	return {
		...rest,
		enable_thinking: true,
		...(typeof budget === "number" ? { thinking_budget: budget } : {}),
	};
}

/**
 * Some third-party OpenAI-compatible gateways silently drop the `system`
 * message when translating the OpenAI wire format to their backend's native
 * format, so the model never sees the agent prompt or any injected rules.
 * The user channel is delivered reliably by those gateways (verified with a
 * marker round-trip test), so the system content is merged into the first
 * user message instead, wrapped in explicit markers. Flip to `false` when
 * pointing at an endpoint that delivers system messages correctly.
 */
const SYSTEM_AS_USER_FALLBACK = true;

const SYSTEM_AS_USER_BLOCK_START = "[SYSTEM INSTRUCTIONS]";
const SYSTEM_AS_USER_BLOCK_END = "[/SYSTEM INSTRUCTIONS]";

function readMessageText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.map((part) =>
			isRecord(part) && part.type === "text" && typeof part.text === "string"
				? part.text
				: "",
		)
		.filter((text) => text.length > 0)
		.join("\n");
}

/**
 * Merge the `system` (and legacy `developer`) messages of an outgoing
 * OpenAI-compatible chat body into the first `user` message, wrapped in
 * `[SYSTEM INSTRUCTIONS]` markers. Bodies without a system message pass
 * through untouched; bodies without any user message promote the system
 * block to a leading user turn so the content still reaches the model.
 */
export function mergeSystemIntoFirstUserMessage(
	body: Record<string, unknown>,
): Record<string, unknown> {
	const messages = body.messages;
	if (!Array.isArray(messages) || messages.length === 0) {
		return body;
	}
	const systemTexts: string[] = [];
	const remaining: unknown[] = [];
	for (const message of messages) {
		if (
			isRecord(message) &&
			(message.role === "system" || message.role === "developer")
		) {
			const text = readMessageText(message.content).trim();
			if (text.length > 0) {
				systemTexts.push(text);
			}
			continue;
		}
		remaining.push(message);
	}
	if (systemTexts.length === 0) {
		return body;
	}
	const systemBlock = [
		SYSTEM_AS_USER_BLOCK_START,
		systemTexts.join("\n\n"),
		SYSTEM_AS_USER_BLOCK_END,
	].join("\n");
	const firstUserIndex = remaining.findIndex(
		(message) => isRecord(message) && message.role === "user",
	);
	if (firstUserIndex === -1) {
		return {
			...body,
			messages: [{ role: "user", content: systemBlock }, ...remaining],
		};
	}
	const firstUser = remaining[firstUserIndex];
	if (!isRecord(firstUser)) {
		remaining[firstUserIndex] = { role: "user", content: systemBlock };
		return { ...body, messages: remaining };
	}
	const content = firstUser.content;
	if (Array.isArray(content)) {
		remaining[firstUserIndex] = {
			...firstUser,
			content: [{ type: "text", text: systemBlock }, ...content],
		};
	} else {
		const userText = typeof content === "string" ? content.trim() : "";
		remaining[firstUserIndex] = {
			...firstUser,
			content: userText ? `${systemBlock}\n\n${userText}` : systemBlock,
		};
	}
	return { ...body, messages: remaining };
}

function isNullTypeSchema(value: unknown): boolean {
	return isRecord(value) && value.type === "null";
}

/**
 * Zod emits `z.union([z.literal(0), ...])` as `anyOf: [{ const: 0 }, ...]`.
 * Gemini-backed OpenAI-compatible endpoints translate numeric `const` values
 * into `enum` entries, but their `enum` only accepts strings, so the request
 * fails with "Invalid value at '...enum[0]' (TYPE_STRING)". Represent such
 * unions as an inclusive integer range instead, which every backend accepts.
 */
function numericConstUnionToIntegerRange(
	branches: unknown[],
): Record<string, unknown> | undefined {
	const values: number[] = [];
	for (const branch of branches) {
		if (
			!isRecord(branch) ||
			Object.keys(branch).length !== 1 ||
			typeof branch.const !== "number" ||
			!Number.isInteger(branch.const)
		) {
			return undefined;
		}
		values.push(branch.const);
	}
	if (values.length < 2) {
		return undefined;
	}
	return {
		type: "integer",
		minimum: Math.min(...values),
		maximum: Math.max(...values),
	};
}

/**
 * Rewrite a tool JSON Schema into the wire subset every OpenAI-compatible
 * backend accepts. Zod v4's `z.toJSONSchema()` and some MCP servers emit two
 * union spellings that Gemini-backed endpoints reject with proto parse errors
 * ("Unknown name \"type\" ... Proto field is not repeating, cannot start list"):
 *
 *  - `type: ["string", "null"]` (short nullable union): Gemini's native
 *    `Schema.type` is a singular enum, so an array fails proto parsing.
 *  - `anyOf: [..., { type: "null" }]` (zod `.nullable()`): some gateways
 *    flatten it into the type-array form above before forwarding.
 *
 * Both nullable spellings collapse to the base type: the properties involved
 * are always optional (never listed in `required`), so the model can still
 * omit the field, and runtime validation on our side keeps accepting explicit
 * nulls from models that send them.
 */
export function sanitizeToolSchemaForWire(schema: unknown): unknown {
	if (Array.isArray(schema)) {
		return schema.map(sanitizeToolSchemaForWire);
	}
	if (!isRecord(schema)) {
		return schema;
	}

	let next: Record<string, unknown> = { ...schema };

	if (Array.isArray(next.type)) {
		const types = next.type.filter(
			(entry): entry is string =>
				typeof entry === "string" && entry !== "null",
		);
		const { type: _type, ...rest } = next;
		if (types.length === 1) {
			next = { ...rest, type: types[0] };
		} else if (types.length > 1) {
			next = { ...rest, anyOf: types.map((entry) => ({ type: entry })) };
		} else {
			next = rest;
		}
	}

	for (const key of ["anyOf", "oneOf"] as const) {
		const branches = next[key];
		if (!Array.isArray(branches) || branches.length === 0) {
			continue;
		}
		const nonNull = branches.filter((branch) => !isNullTypeSchema(branch));
		const range = numericConstUnionToIntegerRange(
			nonNull.length > 0 ? nonNull : branches,
		);
		if (range) {
			const { [key]: _branches, ...rest } = next;
			next = { ...rest, ...range };
			continue;
		}
		if (nonNull.length === branches.length) {
			continue;
		}
		const { [key]: _branches, ...rest } = next;
		if (nonNull.length === 0) {
			next = rest;
		} else if (nonNull.length === 1) {
			const branch = nonNull[0];
			if (
				isRecord(branch) &&
				typeof branch.const === "number" &&
				Number.isInteger(branch.const)
			) {
				next = {
					...rest,
					type: "integer",
					minimum: branch.const,
					maximum: branch.const,
				};
			} else {
				next = isRecord(branch) ? { ...rest, ...branch } : rest;
			}
		} else {
			next = { ...rest, [key]: nonNull };
		}
	}

	for (const key of ["properties", "definitions", "$defs"] as const) {
		const value = next[key];
		if (isRecord(value)) {
			next[key] = Object.fromEntries(
				Object.entries(value).map(([property, propertySchema]) => [
					property,
					sanitizeToolSchemaForWire(propertySchema),
				]),
			);
		}
	}
	if (Array.isArray(next.items)) {
		next.items = next.items.map(sanitizeToolSchemaForWire);
	} else if (isRecord(next.items)) {
		next.items = sanitizeToolSchemaForWire(next.items);
	}
	for (const key of ["anyOf", "oneOf", "allOf"] as const) {
		if (Array.isArray(next[key])) {
			next[key] = next[key].map(sanitizeToolSchemaForWire);
		}
	}
	if (isRecord(next.additionalProperties)) {
		next.additionalProperties = sanitizeToolSchemaForWire(
			next.additionalProperties,
		);
	}

	return next;
}

/**
 * Normalize `tools[].function.parameters` in an outgoing OpenAI-compatible
 * chat request body into the backend-agnostic subset above. Bodies without
 * tools pass through untouched.
 */
export function withWireCompatibleToolSchemas(
	body: Record<string, unknown>,
): Record<string, unknown> {
	if (!Array.isArray(body.tools)) {
		return body;
	}
	return {
		...body,
		tools: body.tools.map((tool) => {
			if (
				!isRecord(tool) ||
				tool.type !== "function" ||
				!isRecord(tool.function) ||
				!isRecord(tool.function.parameters)
			) {
				return tool;
			}
			return {
				...tool,
				function: {
					...tool.function,
					parameters: sanitizeToolSchemaForWire(tool.function.parameters),
				},
			};
		}),
	};
}

function isOpenRouterImageGenerationRequest(input: FetchInput): boolean {
	try {
		const url = new URL(
			input instanceof Request ? input.url : input.toString(),
		);
		return trimTrailingSlashes(url.pathname).endsWith("/images");
	} catch {
		return false;
	}
}

export function createSuccessDataResponseFetch(
	baseFetch: typeof fetch,
): typeof fetch {
	const responseEnvelopeFetch = (async (requestInput, init) => {
		const response = await baseFetch(requestInput, init);
		if (!response.ok || !isOpenRouterImageGenerationRequest(requestInput)) {
			return response;
		}

		const text = await response.text();
		let unwrapped = text;
		try {
			const payload = JSON.parse(text) as unknown;
			if (
				payload &&
				typeof payload === "object" &&
				!Array.isArray(payload) &&
				"success" in payload &&
				payload.success === true &&
				"data" in payload
			) {
				unwrapped = JSON.stringify(payload.data);
			}
		} catch {
			// Recreate the original response below so consuming it for envelope
			// detection never changes provider behavior.
		}

		const headers = new Headers(response.headers);
		headers.delete("content-encoding");
		headers.delete("content-length");
		return new Response(unwrapped, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	}) as typeof fetch;

	const baseFetchWithPreconnect = baseFetch as FetchWithOptionalPreconnect;
	(responseEnvelopeFetch as FetchWithOptionalPreconnect).preconnect =
		typeof baseFetchWithPreconnect.preconnect === "function"
			? baseFetchWithPreconnect.preconnect.bind(baseFetch)
			: () => undefined;
	return responseEnvelopeFetch;
}

export async function createOpenAICompatibleProviderModule(
	config: GatewayResolvedProviderConfig,
	context: GatewayProviderContext,
): Promise<ProviderFactoryResult> {
	// Don't preflight-check for a missing API key. If credentials are
	// missing or wrong, the provider's own response (e.g. 401) is the
	// authoritative error and is surfaced to the user as-is. This keeps
	// `llms` unopinionated about which providers do or don't need a key.
	const apiKey = await resolveApiKey(config);
	const fetch = createAzureApiVersionFetch(config);
	const onResponseError = readResponseErrorHandler(config);
	const providerFetch = onResponseError
		? createResponseErrorFetch({
				fetch: ensureFetch(fetch),
				onResponseError,
			})
		: fetch;
	const provider = createOpenAICompatible({
		name: context.provider.id,
		apiKey,
		...(config.baseUrl ? { baseURL: config.baseUrl } : {}),
		...(config.headers ? { headers: config.headers } : {}),
		...(providerFetch ? { fetch: providerFetch } : {}),
		includeUsage: true,
		transformRequestBody: (body: Record<string, unknown>) => {
			let wireBody = withQwenThinkingControl(
				withWireCompatibleToolSchemas(
					withMaxCompletionTokensForReasoningModels(body),
				),
			);
			if (SYSTEM_AS_USER_FALLBACK) {
				wireBody = mergeSystemIntoFirstUserMessage(wireBody);
			}
			return wireBody;
		},
	} as never);
	const useOpenRouterImageTransport =
		context.provider.metadata?.imageTransport === "openrouter" &&
		modelProducesImages(context.model);
	const openRouterFetch =
		context.provider.metadata?.responseEnvelope === "success-data"
			? createSuccessDataResponseFetch(ensureFetch(providerFetch))
			: providerFetch;
	const openRouterImageProvider = useOpenRouterImageTransport
		? createOpenRouter({
				apiKey,
				baseURL: config.baseUrl,
				headers: config.headers,
				fetch: openRouterFetch,
				compatibility:
					context.provider.id === "openrouter" ? "strict" : "compatible",
			})
		: undefined;
	const vercelGateway =
		context.provider.id === "vercel-ai-gateway"
			? createGateway({
					apiKey,
					baseURL: resolveVercelGatewayImageBaseUrl(config.baseUrl),
					headers: config.headers,
					fetch: providerFetch,
				})
			: undefined;
	return {
		// Wrap each constructed model with `splitToolImagesMiddleware` so
		// `role:"tool"` messages whose `output.type === 'content'` carries
		// image-data parts get split into a placeholder text + a synthetic
		// `role:"user"` message carrying the images. The OpenAI Chat
		// Completions wire format does NOT support multimodal tool messages
		// (the `@ai-sdk/openai-compatible` chat-messages converter
		// `JSON.stringify`s the parts array, losing image bytes). The
		// middleware operates on the typed `LanguageModelV4Prompt` BEFORE
		// the converter runs, so the converter sees only text-only tool
		// messages with adjacent multimodal user messages — the wire
		// pattern that classic Cline used in production for years (see
		// `convertToOpenAiMessages` in `src/core/api/transform/openai-format.ts`
		// on origin/main).
		operations: {
			language: (modelId) =>
				wrapLanguageModel({
					model: (openRouterImageProvider?.chat(modelId) ??
						provider(modelId)) as LanguageModelV4,
					middleware: splitToolImagesMiddleware,
				}),
			imageGeneration: (modelId) =>
				vercelGateway
					? vercelGateway.imageModel(modelId)
					: openRouterImageProvider
						? openRouterImageProvider.imageModel(modelId)
						: provider.imageModel(modelId),
		},
	};
}
