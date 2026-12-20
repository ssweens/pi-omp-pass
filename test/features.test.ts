import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSpotlightToolEnabled, parseSpotlightSwitch, searchStencil, shapeTextByScores, shapeWithSpotlight } from "../extensions/omp-pass/features.ts";

const tempDirs: string[] = [];
afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Stencil web search", () => {
	it("uses the Pass Parallel wire and returns bounded sources", async () => {
		let requestUrl = "";
		let requestHeaders = new Headers();
		let requestBody: Record<string, unknown> = {};
		const result = await searchStencil({
			apiKey: "sk-omp-test",
			query: "Pi extension tools",
			limit: 1,
			recency: "week",
			sessionId: "session-1",
			env: { STENCIL_CLOUD_URL: "https://cloud.test/v1/" },
			fetch: async (input, init) => {
				requestUrl = String(input);
				requestHeaders = new Headers(init?.headers);
				requestBody = JSON.parse(String(init?.body));
				return Response.json({
					search_id: "search-1",
					results: [
						{ title: "First", url: "https://one.test", excerpts: ["A useful excerpt"] },
						{ title: "Second", url: "https://two.test", excerpts: ["Not returned"] },
					],
				});
			},
		});

		expect(requestUrl).toBe("https://cloud.test/v1/search");
		expect(requestHeaders.get("authorization")).toBe("Bearer sk-omp-test");
		expect(requestHeaders.get("x-stencil-client")).toBe("pi-omp-pass");
		expect(requestHeaders.get("x-session-id")).toBe("session-1");
		expect(requestBody).toMatchObject({
			objective: "Pi extension tools",
			search_queries: ["Pi extension tools"],
			mode: "fast",
			max_chars_total: 100_000,
			advanced_settings: { source_policy: { after_date: expect.any(String) } },
		});
		expect(result.details.requestId).toBe("search-1");
		expect(result.details.sources).toHaveLength(1);
		expect(result.text).toContain("A useful excerpt");
		expect(result.text).not.toContain("Not returned");
	});
});

describe("Stencil Spotlight", () => {
	it("parses explicit on/off and status commands", () => {
		expect(parseSpotlightSwitch("on", false)).toEqual({ enabled: true, valid: true });
		expect(parseSpotlightSwitch("off", true)).toEqual({ enabled: false, valid: true });
		expect(parseSpotlightSwitch("status", true)).toEqual({ enabled: true, valid: true });
		expect(parseSpotlightSwitch("", false)).toEqual({ enabled: false, valid: true });
		expect(parseSpotlightSwitch("maybe", true)).toEqual({ enabled: true, valid: false });
	});

	it("filters tool names with OMP's comma-separated setting", () => {
		expect(isSpotlightToolEnabled("bash", "read, bash")).toBe(true);
		expect(isSpotlightToolEnabled("grep", "read, bash")).toBe(false);
		expect(isSpotlightToolEnabled("grep", "*")).toBe(true);
		expect(isSpotlightToolEnabled("grep", " , ")).toBe(true);
		expect(isSpotlightToolEnabled("grep", "")).toBe(true);
	});

	it("keeps high-scoring lines, stores the original, and sends OMP's request shape", async () => {
		const sessionDir = await mkdtemp(join(tmpdir(), "pi-omp-pass-spotlight-"));
		tempDirs.push(sessionDir);
		const text = Array.from({ length: 180 }, (_, index) => `output line ${index + 1}: ${"x".repeat(30)}`).join("\n");
		let requestUrl = "";
		let requestHeaders = new Headers();
		let requestBody: Record<string, unknown> = {};
		const shaped = await shapeWithSpotlight({
			apiKey: "sk-omp-test",
			text,
			source: "bash {\"command\":\"npm test\"}",
			state: { task: "Fix failing tests", intent: "npm test" },
			sessionDir,
			sessionFile: join(sessionDir, "session.jsonl"),
			sessionId: "session-1",
			env: { STENCIL_SPOTLIGHT_URL: "https://spot.test/rank" },
			fetch: async (input, init) => {
				requestUrl = String(input);
				requestHeaders = new Headers(init?.headers);
				requestBody = JSON.parse(String(init?.body));
				const items = requestBody.items as string[];
				const scores = items.map((_, index) => index === 90 ? 1 : 0.01);
				return Response.json({ answers: { relevance: { scores } }, usage: { input_tokens: 123 } });
			},
		});

		expect(shaped).toBeDefined();
		expect(requestUrl).toBe("https://spot.test/rank");
		expect(requestHeaders.get("authorization")).toBe("Bearer sk-omp-test");
		expect(requestHeaders.get("x-stencil-client")).toBe("pi-omp-pass");
		expect(requestHeaders.get("x-session-id")).toBe("session-1");
		expect(requestBody).toMatchObject({
			model: "whiskers-latest",
			state: { task: "Fix failing tests", intent: "npm test" },
			source: "bash {\"command\":\"npm test\"}",
			questions: { relevance: { probe: expect.any(String) } },
			thinking: "med",
		});
		expect((requestBody.items as string[]).length).toBe(180);
		expect(shaped!.text).toContain("output line 91");
		expect(shaped!.text).toContain(shaped!.originalPath);
		expect(await readFile(shaped!.originalPath, "utf8")).toBe(text);
	});

	it("does not rewrite short text or an incomplete score reply", async () => {
		expect(shapeTextByScores("small\ntext", [0.1, 0.9])).toBeUndefined();
		const text = Array.from({ length: 120 }, (_, index) => `line ${index}`).join("\n");
		expect(shapeTextByScores(text, [1])).toBeUndefined();
	});
});
