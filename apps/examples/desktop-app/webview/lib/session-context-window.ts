const SESSION_CONTEXT_WINDOW_STORAGE_KEY =
	"cline.code.session-context-window.v1";

const MAX_CONTEXT_WINDOW_TOKENS = 100_000_000;

type ContextWindowMap = Record<string, number>;

function parseContextWindowMap(raw: string | null): ContextWindowMap {
	if (!raw) {
		return {};
	}
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return {};
		}
		const entries: Array<[string, number]> = [];
		for (const [sessionId, value] of Object.entries(parsed)) {
			const tokens = normalizeContextWindowTokens(value);
			if (tokens !== undefined) {
				entries.push([sessionId, tokens]);
			}
		}
		return Object.fromEntries(entries);
	} catch {
		return {};
	}
}

function readMap(): ContextWindowMap {
	if (typeof window === "undefined") {
		return {};
	}
	try {
		return parseContextWindowMap(
			window.localStorage.getItem(SESSION_CONTEXT_WINDOW_STORAGE_KEY),
		);
	} catch {
		return {};
	}
}

/** Coerce user input into a usable token budget, or `undefined` when invalid. */
export function normalizeContextWindowTokens(
	value: unknown,
): number | undefined {
	const parsed =
		typeof value === "number" ? value : Number(String(value ?? "").trim());
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return undefined;
	}
	return Math.min(MAX_CONTEXT_WINDOW_TOKENS, Math.trunc(parsed));
}

/** The budget remembered for one conversation, or `undefined` for the catalog. */
export function readSessionContextWindow(
	sessionId: string | null | undefined,
): number | undefined {
	if (!sessionId) {
		return undefined;
	}
	return readMap()[sessionId];
}

/** `null` drops the conversation's budget so provider/model settings decide again. */
export function writeSessionContextWindow(
	sessionId: string | null | undefined,
	value: number | null,
): void {
	if (typeof window === "undefined" || !sessionId) {
		return;
	}
	const map = readMap();
	if (value === null) {
		delete map[sessionId];
	} else {
		const tokens = normalizeContextWindowTokens(value);
		if (tokens === undefined) {
			delete map[sessionId];
		} else {
			map[sessionId] = tokens;
		}
	}
	try {
		window.localStorage.setItem(
			SESSION_CONTEXT_WINDOW_STORAGE_KEY,
			JSON.stringify(map),
		);
	} catch {
		// Ignore localStorage persistence failures, as with model selection.
	}
}

export const CONTEXT_WINDOW_PRESETS: ReadonlyArray<{
	label: string;
	tokens: number;
}> = [
	{ label: "32k", tokens: 32_000 },
	{ label: "128k", tokens: 128_000 },
	{ label: "200k", tokens: 200_000 },
	{ label: "400k", tokens: 400_000 },
	{ label: "1M", tokens: 1_000_000 },
];
