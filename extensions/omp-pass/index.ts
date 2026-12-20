/**
 * Omp Pass / Stencil Cloud provider for Pi.
 * /login stencil stores a key in Pi auth.json; STENCIL_API_KEY is also supported.
 * Chat models refresh from /v1/models; Jev uses Stencil's /v1/systemone route.
 * Cost metadata is Cloud list pricing, not subscription-pool metering.
 */
import type {
	Api,
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ClassifierQuestion,
	Model,
	ModelCost,
	ModelInputModality,
	ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import {
	anthropicMessagesApi,
	openAICompletionsApi,
	openAIResponsesApi,
} from "@earendil-works/pi-ai/compat";
import { createProvider } from "@earendil-works/pi-ai/models";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { isSpotlightToolEnabled, parseSpotlightSwitch, searchStencil, shapeWithSpotlight } from "./features.ts";

const PROVIDER_ID = "stencil";
const DEFAULT_CLOUD_ROOT = "https://cloud.stencil.so";
const CHAT_APIS = ["openai-completions", "openai-responses", "anthropic-messages"] as const;
type ChatApi = (typeof CHAT_APIS)[number];

const searchToolSchema = Type.Object({
	query: Type.String({ minLength: 1, description: "Web search query." }),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 40, description: "Maximum number of results (default 10)." })),
	recency: Type.Optional(Type.Union([
		Type.Literal("day"),
		Type.Literal("week"),
		Type.Literal("month"),
		Type.Literal("year"),
	])),
});
type SearchToolParams = Static<typeof searchToolSchema>;

const decisionQuestionSchema = Type.Union([
	Type.Object({
		id: Type.String({ minLength: 1 }),
		type: Type.Literal("bool"),
		instructions: Type.String({ minLength: 1 }),
		criteria: Type.Object({ true: Type.String(), false: Type.String() }),
	}),
	Type.Object({
		id: Type.String({ minLength: 1 }),
		type: Type.Literal("choice"),
		instructions: Type.String({ minLength: 1 }),
		criteria: Type.Record(Type.String(), Type.String()),
	}),
	Type.Object({
		id: Type.String({ minLength: 1 }),
		type: Type.Literal("score"),
		instructions: Type.String({ minLength: 1 }),
		criteria: Type.Array(Type.String(), { minItems: 2 }),
	}),
]);
const decisionToolSchema = Type.Object({
	state: Type.Union([Type.String(), Type.Record(Type.String(), Type.Unknown())]),
	questions: Type.Array(decisionQuestionSchema, { minItems: 1, maxItems: 32 }),
});
type DecisionToolParams = Static<typeof decisionToolSchema>;

type ChatSeed = {
	id: string;
	name: string;
	api: ChatApi;
	reasoning: boolean;
	input: ModelInputModality[];
	contextWindow: number;
	maxTokens: number;
	cost: ModelCost;
};

const CHAT_SEEDS: ChatSeed[] = [
	{
		id: "google/gemini-4-neon",
		name: "Gemini 4 Neon",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 262_144,
		cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 3.75 },
	},
	{
		id: "google/gemini-4-carbon",
		name: "Gemini 4 Carbon",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 262_144,
		cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
	},
	{
		id: "google/gemini-4-hydrogen",
		name: "Gemini 4 Hydrogen",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 262_144,
		cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.875 },
	},
	{
		id: "deepseek/deepseek-v4.1-flash",
		name: "DeepSeek V4.1 Flash",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 384_000,
		cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
	},
	{
		id: "meta/muse-glimmer-1.5",
		name: "Muse Glimmer 1.5",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_048_576,
		maxTokens: 128_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	},
	{
		id: "anthropic/claude-opus-5-5",
		name: "Claude Opus 5.5",
		api: "anthropic-messages",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
	},
	{
		id: "anthropic/claude-fable-5-2",
		name: "Claude Fable 5.2",
		api: "anthropic-messages",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
	},
	{
		id: "anthropic/claude-sonnet-5-5",
		name: "Claude Sonnet 5.5",
		api: "anthropic-messages",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	},
	{
		id: "anthropic/claude-haiku-5-5",
		name: "Claude Haiku 5.5",
		api: "anthropic-messages",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
	},
	{
		id: "openai/gpt-6.3-astra",
		name: "GPT-6.3 Astra",
		api: "openai-responses",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_050_000,
		maxTokens: 128_000,
		cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
	},
	{
		id: "openai/gpt-6.2-astra",
		name: "GPT-6.2 Astra",
		api: "openai-responses",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_050_000,
		maxTokens: 128_000,
		cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
	},
	{
		id: "openai/gpt-6-astra",
		name: "GPT-6 Astra",
		api: "openai-responses",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_050_000,
		maxTokens: 128_000,
		cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
	},
	{
		id: "openai/gpt-6.2-sol",
		name: "GPT-6.2 Sol",
		api: "openai-responses",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_050_000,
		maxTokens: 128_000,
		cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	},
	{
		id: "openai/gpt-6.1-terra",
		name: "GPT-6.1 Terra",
		api: "openai-responses",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_050_000,
		maxTokens: 128_000,
		cost: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
	},
	{
		id: "openai/gpt-6-luna",
		name: "GPT-6 Luna",
		api: "openai-responses",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_050_000,
		maxTokens: 128_000,
		cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
	},
];

const JEV_IDS = ["jev-latest", "jev-1.16.0", "jev-1.14.0", "jev-1.13.0"];

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function stringValue(...values: unknown[]): string | undefined {
	return values.find((value): value is string => typeof value === "string" && value.length > 0);
}

function numberValue(...values: unknown[]): number | undefined {
	for (const value of values) {
		const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
		if (Number.isFinite(parsed) && parsed >= 0) return parsed;
	}
	return undefined;
}

function strings(value: unknown): string[] {
	if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
	return typeof value === "string" ? [value] : [];
}

function cloudRootFromApiBase(baseUrl: string): string {
	return baseUrl.replace(/\/v1\/?$/i, "").replace(/\/+$/, "");
}

function apiBaseFrom(value: string): string {
	const normalized = value.replace(/\/+$/, "");
	return /\/v1$/i.test(normalized) ? normalized : `${normalized}/v1`;
}

function modelApi(id: string, raw: Record<string, unknown>): ChatApi {
	const explicit = stringValue(raw.api);
	if (explicit && (CHAT_APIS as readonly string[]).includes(explicit)) return explicit as ChatApi;
	const idVendor = id.includes("/") ? id.split("/", 1)[0].toLowerCase() : undefined;
	const declaredVendor = stringValue(raw.vendor, raw.model_provider, raw.provider)?.toLowerCase();
	const vendor = idVendor === "anthropic" || idVendor === "openai" ? idVendor : declaredVendor ?? idVendor;
	if (vendor === "anthropic") return "anthropic-messages";
	if (vendor === "openai") return "openai-responses";
	return "openai-completions";
}

function supportedEfforts(raw: Record<string, unknown>): string[] {
	const reasoning = record(raw.reasoning);
	return [
		...strings(raw.supported_reasoning_levels),
		...strings(raw.supportedReasoningLevels),
		...strings(reasoning?.supported_efforts),
		...strings(reasoning?.supportedEfforts),
	];
}

function thinkingMap(raw: Record<string, unknown>): ThinkingLevelMap | undefined {
	const efforts = new Set(supportedEfforts(raw).map((effort) => effort.toLowerCase()));
	if (efforts.size === 0) return undefined;
	const map: ThinkingLevelMap = {};
	for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
		map[level] = efforts.has(level) ? level : null;
	}
	return map;
}

function inputModalities(raw: Record<string, unknown>, fallback?: ChatSeed): ModelInputModality[] {
	const capabilities = raw.capabilities;
	const capabilityRecord = record(capabilities);
	const modalities = record(raw.modalities);
	const declared = [
		...strings(raw.input),
		...strings(raw.input_modalities),
		...strings(raw.inputModalities),
		...strings(modalities?.input),
		...strings(capabilities),
	];
	const image = declared.some((item) => /image|vision/i.test(item)) ||
		capabilityRecord?.image === true || capabilityRecord?.vision === true;
	if (declared.length === 0 && fallback) return [...fallback.input];
	return image ? ["text", "image"] : ["text"];
}

function modelCost(raw: Record<string, unknown>, fallback?: ChatSeed): ModelCost {
	const source = record(raw.cost) ?? record(raw.listPrice) ?? record(raw.list_price) ?? {};
	const fallbackCost = fallback?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return {
		input: numberValue(source.input, source.inputPerMillion, source.input_per_million) ?? fallbackCost.input,
		output: numberValue(source.output, source.outputPerMillion, source.output_per_million) ?? fallbackCost.output,
		cacheRead: numberValue(source.cacheRead, source.cache_read, source.cacheReadPerMillion) ?? fallbackCost.cacheRead,
		cacheWrite: numberValue(source.cacheWrite, source.cache_write, source.cacheWritePerMillion) ?? fallbackCost.cacheWrite,
	};
}

function chatModel(rawValue: unknown, cloudRoot: string): Model<Api> | undefined {
	const raw = record(rawValue);
	if (!raw) return undefined;
	const id = stringValue(raw.id, raw.model);
	if (!id) return undefined;
	const fallback = CHAT_SEEDS.find((seed) => seed.id === id);
	const api = modelApi(id, raw);
	const limits = record(raw.limits);
	const contextWindow = numberValue(
		raw.contextWindow,
		raw.context_window,
		raw.maxContextWindow,
		raw.max_context_window,
		limits?.context,
		limits?.contextWindow,
	) ?? fallback?.contextWindow ?? 128_000;
	const maxTokens = numberValue(
		raw.maxTokens,
		raw.max_tokens,
		raw.maxOutputTokens,
		raw.max_output_tokens,
		limits?.maxTokens,
	) ?? fallback?.maxTokens ?? 32_768;
	const reasoning = typeof raw.reasoning === "boolean"
		? raw.reasoning
		: typeof record(raw.reasoning)?.enabled === "boolean"
			? (record(raw.reasoning)?.enabled as boolean)
			: supportedEfforts(raw).length > 0 || fallback?.reasoning === true;
	const levels = thinkingMap(raw);
	const baseUrl = api === "anthropic-messages" ? cloudRoot : `${cloudRoot}/v1`;

	return {
		id,
		name: stringValue(raw.name, raw.display_name, raw.displayName) ?? fallback?.name ?? id,
		api,
		provider: PROVIDER_ID,
		baseUrl,
		input: inputModalities(raw, fallback),
		cost: modelCost(raw, fallback),
		reasoning,
		contextWindow,
		maxTokens,
		...(levels ? { thinkingLevelMap: levels } : {}),
	};
}

function modelsFromResponse(payload: unknown, cloudRoot: string): Model<Api>[] {
	const root = record(payload);
	const nestedData = record(root?.data);
	const candidate: unknown[] | undefined = Array.isArray(payload)
		? payload
		: [root?.data, root?.models, nestedData?.models].find((value): value is unknown[] => Array.isArray(value));
	if (!candidate) throw new Error("Stencil Cloud returned an unrecognized model catalog");
	const models = candidate
		.map((item: unknown) => chatModel(item, cloudRoot))
		.filter((model): model is Model<Api> => model !== undefined);
	if (models.length === 0) throw new Error("Stencil Cloud returned no usable chat models");
	return [...new Map(models.map((model) => [model.id, model])).values()];
}

function seedChatModels(cloudRoot: string): Model<Api>[] {
	return CHAT_SEEDS.map((seed) => ({
		...seed,
		provider: PROVIDER_ID,
		baseUrl: seed.api === "anthropic-messages" ? cloudRoot : `${cloudRoot}/v1`,
	}));
}

function jevModels(cloudRoot: string): ClassifierModel<ClassifierApi>[] {
	return JEV_IDS.map((id) => ({
		type: "classifier",
		id,
		name: id === "jev-latest" ? "Jev Latest" : `Jev ${id.replace("jev-", "")}`,
		api: "typesafe-system-one",
		provider: PROVIDER_ID,
		baseUrl: `${cloudRoot}/v1`,
		input: ["text", "image"],
		cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_000,
	}));
}

function keyFromCredential(credential: unknown): string | undefined {
	const value = record(credential);
	return value?.type === "api_key" && typeof value.key === "string" ? value.key : undefined;
}

async function fetchRoster(baseUrl: string, apiKey: string, signal?: AbortSignal): Promise<unknown> {
	const response = await fetch(`${apiBaseFrom(baseUrl)}/models`, {
		headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
		signal,
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Stencil Cloud model discovery failed (HTTP ${response.status})`);
	}
	return response.json();
}

const initialCloudRoot = cloudRootFromApiBase(
	apiBaseFrom(process.env.STENCIL_CLOUD_URL || DEFAULT_CLOUD_ROOT),
);
const initialApiBase = `${initialCloudRoot}/v1`;

export default function (pi: ExtensionAPI) {
	let spotlightEnabled = false;
	const systemOneProvider = builtinProviders().find((provider) => provider.id === "typesafe");
	if (!systemOneProvider?.classify) throw new Error("Pi's TypeSafe classifier API is unavailable");

	pi.registerProvider(
		createProvider({
			id: PROVIDER_ID,
			name: "Omp Pass (Stencil Cloud)",
			baseUrl: initialApiBase,
			auth: {
				apiKey: {
					name: "Omp Pass API key",
					async login(interaction) {
						const apiKey = (await interaction.prompt({
							type: "secret",
							message: "Stencil Cloud API key (sk-omp-…)",
							placeholder: "sk-omp-…",
						})).trim();
						if (!apiKey) throw new Error("An Omp Pass API key is required");
						const cloudRoot = cloudRootFromApiBase(
							apiBaseFrom(process.env.STENCIL_CLOUD_URL || DEFAULT_CLOUD_ROOT),
						);
						await fetchRoster(`${cloudRoot}/v1`, apiKey, interaction.signal);
						return { type: "api_key", key: apiKey };
					},
					async resolve({ ctx, credential }) {
						const apiKey = keyFromCredential(credential) ?? (await ctx.env("STENCIL_API_KEY"));
						return apiKey
							? {
								auth: { apiKey, headers: { Authorization: `Bearer ${apiKey}` } },
								source: keyFromCredential(credential) ? "Omp Pass API key" : "STENCIL_API_KEY",
							}
							: undefined;
					},
				},
			},
			models: [...seedChatModels(initialCloudRoot), ...jevModels(initialCloudRoot)],
			fetchModels: async (context) => {
				if (!context.allowNetwork) return [...seedChatModels(initialCloudRoot), ...jevModels(initialCloudRoot)];
				const apiKey = keyFromCredential(context.credential) ?? process.env.STENCIL_API_KEY;
				if (!apiKey) throw new Error("Log in with /login stencil or set STENCIL_API_KEY");
				const apiBase = apiBaseFrom(context.baseUrl || initialApiBase);
				const cloudRoot = cloudRootFromApiBase(apiBase);
				const payload = await fetchRoster(apiBase, apiKey, context.signal);
				return [...modelsFromResponse(payload, cloudRoot), ...jevModels(cloudRoot)];
			},
			api: {
				"openai-completions": openAICompletionsApi(),
				"openai-responses": openAIResponsesApi(),
				"anthropic-messages": anthropicMessagesApi(),
			},
			classifiers: {
				"typesafe-system-one": { classify: systemOneProvider.classify },
			},
		}),
	);

	pi.registerCommand("spotlight", {
		description: "Turn Spotlight result shaping on or off",
		getArgumentCompletions: (prefix) => {
			const values = ["on", "off", "status"].filter((value) => value.startsWith(prefix.toLowerCase()));
			return values.map((value) => ({ value, label: value }));
		},
		handler: async (args, ctx) => {
			const result = parseSpotlightSwitch(args, spotlightEnabled);
			if (!result.valid) {
				ctx.ui.notify("Usage: /spotlight [on|off|status]", "warning");
				return;
			}
			spotlightEnabled = result.enabled;
			const status = `Spotlight: ${spotlightEnabled ? "on" : "off"}`;
			ctx.ui.setStatus("stencil-spotlight", status);
			ctx.ui.notify(status, "info");
		},
	});
	pi.on("session_start", (_event, ctx) => {
		ctx.ui.setStatus("stencil-spotlight", `Spotlight: ${spotlightEnabled ? "on" : "off"}`);
	});

	pi.registerTool({
		name: "stencil_web_search",
		label: "Stencil Web Search",
		description: "Search the web through Omp Pass's Parallel-backed Stencil search service.",
		promptSnippet: "stencil_web_search(query, limit?, recency?) — search the web using Omp Pass.",
		parameters: searchToolSchema,
		async execute(_toolCallId, params: SearchToolParams, signal, _onUpdate, ctx) {
			const apiKey = (await ctx.modelRegistry.getApiKeyForProvider(PROVIDER_ID)) || process.env.STENCIL_API_KEY;
			if (!apiKey) throw new Error("Log in with /login stencil or set STENCIL_API_KEY");
			const result = await searchStencil({
				apiKey,
				...params,
				sessionId: ctx.sessionManager.getSessionId(),
				signal,
			});
			return { content: [{ type: "text", text: result.text }], details: result.details };
		},
	});

	pi.registerTool({
		name: "stencil_decide",
		label: "Jev Decision",
		description: "Ask Omp Pass Jev for typed boolean, choice, or score judgments with probabilities.",
		promptSnippet: "stencil_decide(state, questions) — use Jev for bounded typed judgments, not prose generation.",
		parameters: decisionToolSchema,
		async execute(_toolCallId, params: DecisionToolParams, signal, _onUpdate, ctx) {
			const model = ctx.modelRegistry.findOfType("classifier", PROVIDER_ID, "jev-latest");
			if (!model) throw new Error("Jev is not registered; reload the Omp Pass extension");
			const questions: Record<string, ClassifierQuestion> = {};
			for (const question of params.questions) {
				if (questions[question.id]) throw new Error(`Duplicate Jev question id: ${question.id}`);
				if (question.type === "choice" && Object.keys(question.criteria).length < 2) {
					throw new Error(`Choice question ${question.id} needs at least two criteria`);
				}
				questions[question.id] = {
					type: question.type,
					instructions: question.instructions,
					criteria: question.criteria,
				} as ClassifierQuestion;
			}
			const state = typeof params.state === "string" ? { text: params.state } : params.state;
			const context: ClassifierContext = { state: state as ClassifierContext["state"], questions };
			const result = await ctx.modelRegistry.classify(model, context, { signal });
			if (result.stopReason !== "stop") throw new Error(result.errorMessage || `Jev stopped: ${result.stopReason}`);
			return {
				content: [{ type: "text", text: JSON.stringify({ model: result.model, answers: result.answers }, null, 2) }],
				details: result,
				usage: result.usage,
			};
		},
	});

	pi.on("tool_result", async (event, ctx) => {
		if (!spotlightEnabled || event.isError) return;
		if (!isSpotlightToolEnabled(event.toolName)) return;
		if (event.structuredContent !== undefined || event.content.some((block) => block.type !== "text")) return;
		const text = event.content.map((block) => block.type === "text" ? block.text : "").join("\n");
		if (text.length <= 3_900) return;
		const apiKey = (await ctx.modelRegistry.getApiKeyForProvider(PROVIDER_ID)) || process.env.STENCIL_API_KEY;
		if (!apiKey) return;
		try {
			const state = spotlightState(ctx.sessionManager.getBranch());
			const source = `${event.toolName} ${JSON.stringify(event.input)}`.slice(0, 2_000);
			const shaped = await shapeWithSpotlight({
				apiKey,
				text,
				source,
				state,
				sessionDir: ctx.sessionManager.getSessionDir(),
				sessionFile: ctx.sessionManager.getSessionFile(),
				sessionId: ctx.sessionManager.getSessionId(),
				signal: ctx.signal,
			});
			if (shaped) return { content: [{ type: "text", text: shaped.text }] };
		} catch {
			// Spotlight is an optional ranker; a failed request must not fail the original tool call.
		}
	});
}

function spotlightState(entries: readonly { type: string; message?: unknown }[]) {
	let task = "";
	let said = "";
	let intent = "";
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message = record(entry.message);
		if (!message) continue;
		const rawContent = message.content;
		const content = typeof rawContent === "string"
			? rawContent
			: Array.isArray(rawContent)
				? rawContent
					.filter((part) => record(part)?.type === "text" && typeof record(part)?.text === "string")
					.map((part) => String(record(part)?.text))
					.join("\n")
				: "";
		if (!content.trim()) continue;
		if (message.role === "user") {
			if (!task) task = content;
			intent = content;
		} else if (message.role === "assistant") {
			said = content;
		}
	}
	return { task: task.slice(0, 2_000), said: said.slice(-2_000), intent: intent.slice(0, 2_000) };
}
