import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const DEFAULT_CLOUD_ROOT = "https://cloud.stencil.so";
const SEARCH_MAX_CHARS = 100_000;
const SPOTLIGHT_MAX_BODY_BYTES = 32 * 1024 * 1024;
const SPOTLIGHT_TRIGGER_CHARS = 3_900;
const SPOTLIGHT_OUTPUT_CHARS = 3_000;
const SPOTLIGHT_MODEL = "whiskers-latest";
const SPOTLIGHT_PROBE =
	"Which output lines are most relevant to the current task? Favor concrete evidence, errors, paths, and results; ignore boilerplate.";
const STENCIL_CLIENT_HEADER = "X-Stencil-Client";
const STENCIL_SESSION_HEADER = "X-Session-ID";

type Fetcher = typeof fetch;
type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as JsonRecord)
		: undefined;
}

function cloudRoot(env: NodeJS.ProcessEnv = process.env): string {
	return (env.STENCIL_CLOUD_URL || DEFAULT_CLOUD_ROOT).replace(/\/+$/, "").replace(/\/v1$/i, "");
}

export function isSpotlightToolEnabled(toolName: string, configuredTools = process.env.PI_SPOTLIGHT_TOOLS): boolean {
	if (!configuredTools?.trim()) return true;
	const names = configuredTools.split(",").map((name) => name.trim()).filter(Boolean);
	return names.length === 0 || names.includes("*") || names.includes(toolName);
}

export function parseSpotlightSwitch(
	args: string,
	current: boolean,
): { enabled: boolean; valid: boolean } {
	const value = args.trim().toLowerCase();
	if (value === "on") return { enabled: true, valid: true };
	if (value === "off") return { enabled: false, valid: true };
	if (!value || value === "status") return { enabled: current, valid: true };
	return { enabled: current, valid: false };
}

export function stencilEndpoint(
	path: "/v1/search" | "/v1/spotlight",
	envName: "STENCIL_SEARCH_URL" | "STENCIL_SPOTLIGHT_URL",
	env: NodeJS.ProcessEnv = process.env,
): string {
	return env[envName]?.trim() || `${cloudRoot(env)}${path}`;
}

function signalWithTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function errorText(payload: unknown, fallback: string): string {
	const root = asRecord(payload);
	const error = asRecord(root?.error);
	return typeof error?.message === "string"
		? error.message
		: typeof root?.message === "string"
			? root.message
			: fallback;
}

export interface StencilSearchOptions {
	apiKey: string;
	query: string;
	limit?: number;
	recency?: "day" | "week" | "month" | "year";
	sessionId?: string;
	env?: NodeJS.ProcessEnv;
	fetch?: Fetcher;
	signal?: AbortSignal;
}

export interface StencilSearchResult {
	text: string;
	details: { provider: "parallel"; requestId: string; sources: Array<{ title: string; url: string; excerpts: string[] }> };
}

function afterDate(recency: NonNullable<StencilSearchOptions["recency"]>): string {
	const days = { day: 1, week: 7, month: 30, year: 365 }[recency];
	const date = new Date();
	date.setUTCDate(date.getUTCDate() - days);
	return date.toISOString().slice(0, 10);
}

export async function searchStencil(options: StencilSearchOptions): Promise<StencilSearchResult> {
	const { apiKey, query, env = process.env, fetch: fetcher = fetch, signal } = options;
	const sourcePolicy = options.recency ? { after_date: afterDate(options.recency) } : undefined;
	const body = JSON.stringify({
		objective: query,
		search_queries: [query],
		mode: "fast",
		max_chars_total: SEARCH_MAX_CHARS,
		...(sourcePolicy && { advanced_settings: { source_policy: sourcePolicy } }),
	});
	const response = await fetcher(stencilEndpoint("/v1/search", "STENCIL_SEARCH_URL", env), {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
			"User-Agent": "pi-omp-pass",
			[STENCIL_CLIENT_HEADER]: "pi-omp-pass",
			...(options.sessionId && { [STENCIL_SESSION_HEADER]: options.sessionId }),
		},
		body,
		signal: signalWithTimeout(signal, 60_000),
	});
	if (!response.ok) {
		const text = await response.text();
		let payload: unknown;
		try {
			payload = JSON.parse(text);
		} catch {
			payload = undefined;
		}
		throw new Error(`Stencil web search failed (HTTP ${response.status}): ${errorText(payload, text.slice(0, 300))}`);
	}

	const payload = asRecord(await response.json());
	if (!payload || !Array.isArray(payload.results)) throw new Error("Stencil web search returned an invalid response");
	const limit = Math.max(1, Math.min(options.limit ?? 10, 40));
	const sources = payload.results
		.map((value) => {
			const item = asRecord(value);
			if (!item || typeof item.url !== "string") return undefined;
			const excerpts = Array.isArray(item.excerpts)
				? item.excerpts.filter((excerpt): excerpt is string => typeof excerpt === "string")
				: [];
			return {
				title: typeof item.title === "string" ? item.title : item.url,
				url: item.url,
				excerpts,
				publishedDate: typeof item.publish_date === "string" ? item.publish_date : undefined,
			};
		})
		.filter((source): source is NonNullable<typeof source> => source !== undefined)
		.slice(0, limit);
	const requestId = typeof payload.search_id === "string" ? payload.search_id : "";
	const text = sources.length
		? sources
				.map((source, index) => {
					const age = source.publishedDate ? ` (${source.publishedDate})` : "";
					const excerpts = source.excerpts.map((excerpt) => `    ${excerpt}`).join("\n");
					return `[${index + 1}] ${source.title}${age}\n    ${source.url}${excerpts ? `\n${excerpts}` : ""}`;
				})
				.join("\n\n")
		: "No results.";
	return {
		text,
		details: { provider: "parallel", requestId, sources },
	};
}

export interface SpotlightState {
	task?: string;
	said?: string;
	intent?: string;
	commands?: string[];
}

export interface SpotlightOptions {
	apiKey: string;
	text: string;
	source: string;
	state: SpotlightState;
	sessionDir?: string;
	sessionFile?: string;
	sessionId?: string;
	env?: NodeJS.ProcessEnv;
	fetch?: Fetcher;
	signal?: AbortSignal;
}

function spotlightScores(payload: unknown, itemCount: number): number[] | undefined {
	const answers = asRecord(asRecord(payload)?.answers);
	const answer = asRecord(answers?.relevance);
	const scores = answer?.scores;
	return Array.isArray(scores) && scores.length === itemCount && scores.every((score) => typeof score === "number" && Number.isFinite(score))
		? (scores as number[])
		: undefined;
}

function renderSelectedLines(lines: string[], keep: Set<number>): string {
	const parts: string[] = [];
	let omittedStart = -1;
	for (let i = 0; i < lines.length; i++) {
		if (!keep.has(i)) {
			if (omittedStart < 0) omittedStart = i;
			continue;
		}
		if (omittedStart >= 0) {
			parts.push(`[lines ${omittedStart + 1}-${i} omitted]`);
			omittedStart = -1;
		}
		parts.push(lines[i]);
	}
	if (omittedStart >= 0) parts.push(`[lines ${omittedStart + 1}-${lines.length} omitted]`);
	return parts.join("\n");
}

export function shapeTextByScores(text: string, scores: readonly number[], maxChars = SPOTLIGHT_OUTPUT_CHARS): string | undefined {
	const lines = text.split("\n");
	if (text.length <= SPOTLIGHT_TRIGGER_CHARS || lines.length < 2 || scores.length !== lines.length) return undefined;

	const ranked = scores.map((score, index) => ({ score, index })).sort((a, b) => b.score - a.score || a.index - b.index);
	const keep = new Set<number>();
	let reserved = 0;
	const reserve = (index: number) => {
		if (keep.has(index)) return;
		const cost = lines[index].length + 64;
		if (reserved + cost <= maxChars - 160) {
			keep.add(index);
			reserved += cost;
		}
	};
	reserve(0);
	reserve(lines.length - 1);
	for (const { index } of ranked) reserve(index);
	if (keep.size === lines.length) return undefined;

	let shaped = renderSelectedLines(lines, keep);
	while (shaped.length > maxChars && keep.size > 1) {
		const removable = [...ranked].reverse().find(({ index }) => keep.has(index) && index !== 0 && index !== lines.length - 1);
		if (!removable) break;
		keep.delete(removable.index);
		shaped = renderSelectedLines(lines, keep);
	}
	if (shaped.length > maxChars) shaped = `${shaped.slice(0, maxChars - 1)}…`;
	return `[Spotlight kept ${keep.size}/${lines.length} lines; original saved in the session artifacts.]\n${shaped}`;
}

export async function shapeWithSpotlight(options: SpotlightOptions): Promise<{ text: string; originalPath: string } | undefined> {
	const { apiKey, text, source, state, env = process.env, fetch: fetcher = fetch, signal } = options;
	if (!options.sessionDir || !options.sessionFile || text.length <= SPOTLIGHT_TRIGGER_CHARS) return undefined;
	const items = text.split("\n");
	if (items.length < 2) return undefined;

	const body = JSON.stringify({
		model: env.STENCIL_SPOTLIGHT_MODEL?.trim() || SPOTLIGHT_MODEL,
		state,
		source,
		items,
		questions: { relevance: { probe: SPOTLIGHT_PROBE } },
		thinking: "med",
	});
	if (Buffer.byteLength(body) > SPOTLIGHT_MAX_BODY_BYTES) return undefined;
	const response = await fetcher(stencilEndpoint("/v1/spotlight", "STENCIL_SPOTLIGHT_URL", env), {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
			"User-Agent": "pi-omp-pass",
			[STENCIL_CLIENT_HEADER]: "pi-omp-pass",
			...(options.sessionId && { [STENCIL_SESSION_HEADER]: options.sessionId }),
		},
		body,
		signal: signalWithTimeout(signal, 5_000),
	});
	if (!response.ok) return undefined;
	const scores = spotlightScores(await response.json(), items.length);
	if (!scores) return undefined;
	const shaped = shapeTextByScores(text, scores, SPOTLIGHT_OUTPUT_CHARS - 160);
	if (!shaped) return undefined;

	const sessionDir = options.sessionDir;
	const artifactDir = join(sessionDir, "spotlight");
	await mkdir(artifactDir, { recursive: true });
	const originalPath = join(artifactDir, `${randomUUID()}.log`);
	await writeFile(originalPath, text, "utf8");
	return { text: `${shaped}\nOriginal output: ${originalPath}`, originalPath };
}
