/**
 * Tests for the LLM proxy server: helper functions and model-fetching logic.
 *
 * These tests do NOT start Bun.serve — they focus on:
 * - Helper functions (makeOpenAIError, jsonResponse, parseBody, extractBearerToken)
 * - Model-fetching functions (fetchModelsFromBackend, getModelsFromCache, fetchModels)
 *
 * @vitest-environment node
 */

import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// ---------------------------------------------------------------------------
// Mock getVersion so network-dependent header doesn't need a real package.json
// ---------------------------------------------------------------------------

vi.mock("../../utils.js", () => ({
	getVersion: () => "test-version",
}))

// ---------------------------------------------------------------------------
// Mock node:fs so getModelsFromCache can be controlled per-test
// ---------------------------------------------------------------------------

vi.mock("node:fs", () => ({
	readFileSync: vi.fn(),
}))

// ---------------------------------------------------------------------------
// Helpers — import directly from the module under test
// ---------------------------------------------------------------------------

import { extractBearerToken, jsonResponse, makeOpenAIError, parseBody } from "./server.js"

// ---------------------------------------------------------------------------
// Models module — import after mocks are established
// ---------------------------------------------------------------------------

import { ModelFetchError, fetchModels, fetchModelsFromBackend, getModelsFromCache } from "./models.js"

// ---------------------------------------------------------------------------
// Helper: build a minimal Request object
// ---------------------------------------------------------------------------

function makeRequest(overrides: RequestInit & { url?: string; method?: string } = {}): Request {
	return new Request(overrides.url ?? "http://localhost:8787/v1/models", {
		method: "GET",
		...overrides,
	})
}

// ---------------------------------------------------------------------------
// makeOpenAIError
// ---------------------------------------------------------------------------

describe("makeOpenAIError", () => {
	it("returns correct OpenAI error JSON shape", () => {
		const result = makeOpenAIError("too many requests", "rate_limit", "rate_limit_error")

		expect(result).toEqual({
			error: {
				message: "too many requests",
				type: "rate_limit",
				param: null,
				code: "rate_limit_error",
			},
		})
	})

	it("uses default type and null code when not provided", () => {
		const result = makeOpenAIError("something went wrong")

		expect(result).toEqual({
			error: {
				message: "something went wrong",
				type: "internal_error",
				param: null,
				code: null,
			},
		})
	})

	it("accepts null explicitly for code", () => {
		const result = makeOpenAIError("not found", "not_found", null)

		expect(result.error.code).toBeNull()
		expect(result.error.type).toBe("not_found")
	})
})

// ---------------------------------------------------------------------------
// jsonResponse
// ---------------------------------------------------------------------------

describe("jsonResponse", () => {
	it("returns a Response with Content-Type: application/json", () => {
		const result = jsonResponse({ ok: true })

		expect(result.headers.get("Content-Type")).toBe("application/json")
	})

	it("JSON-stringifies the body", async () => {
		const body = { error: { message: "fail", type: "oops", param: null, code: null } }
		const result = jsonResponse(body)

		const text = await result.text()
		expect(text).toBe(JSON.stringify(body))
	})

	it("passes through status and additional headers", () => {
		const result = jsonResponse({ msg: "hi" }, { status: 201, headers: { "X-Foo": "bar" } })

		expect(result.status).toBe(201)
		expect(result.headers.get("X-Foo")).toBe("bar")
		// Content-Type is still set (merge with existing headers)
		expect(result.headers.get("Content-Type")).toBe("application/json")
	})
})

// ---------------------------------------------------------------------------
// parseBody
// ---------------------------------------------------------------------------

describe("parseBody", () => {
	it("returns null for GET requests", async () => {
		const req = makeRequest({ method: "GET" })
		const result = await parseBody(req)
		expect(result).toBeNull()
	})

	it("returns null for OPTIONS requests", async () => {
		const req = makeRequest({ method: "OPTIONS" })
		const result = await parseBody(req)
		expect(result).toBeNull()
	})

	it("parses valid JSON body with application/json content-type", async () => {
		const body = { model: "gpt-4", messages: [] }
		const req = makeRequest({
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		})

		const result = await parseBody(req)
		expect(result).toEqual(body)
	})

	it("returns null when content-type is not application/json", async () => {
		const req = makeRequest({
			method: "POST",
			headers: { "Content-Type": "text/plain" },
			body: "hello",
		})

		const result = await parseBody(req)
		expect(result).toBeNull()
	})

	it("returns null when content-type header is missing", async () => {
		const req = makeRequest({
			method: "POST",
			body: JSON.stringify({ foo: "bar" }),
		})

		const result = await parseBody(req)
		expect(result).toBeNull()
	})

	it("returns null for malformed JSON", async () => {
		const req = makeRequest({
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "not valid json",
		})

		const result = await parseBody(req)
		expect(result).toBeNull()
	})
})

// ---------------------------------------------------------------------------
// extractBearerToken
// ---------------------------------------------------------------------------

describe("extractBearerToken", () => {
	it("returns the token from a valid Bearer header", () => {
		const req = makeRequest({
			headers: { Authorization: "Bearer sk-abc123xyz" },
		})

		const result = extractBearerToken(req)
		expect(result).toBe("sk-abc123xyz")
	})

	it("returns null when Authorization header is missing", () => {
		const req = makeRequest()

		const result = extractBearerToken(req)
		expect(result).toBeNull()
	})

	it("returns null for malformed header (no Bearer prefix)", () => {
		const req = makeRequest({
			headers: { Authorization: "Basic abc123" },
		})

		const result = extractBearerToken(req)
		expect(result).toBeNull()
	})

	it("returns null for empty Bearer token", () => {
		const req = makeRequest({
			headers: { Authorization: "Bearer " },
		})

		const result = extractBearerToken(req)

		expect(result).toBeNull()
	})
})

// ---------------------------------------------------------------------------
// fetchModelsFromBackend
// ---------------------------------------------------------------------------

describe("fetchModelsFromBackend", () => {
	beforeEach(() => {
		vi.resetAllMocks()
	})

	it("returns OpenAI models list on 200 success", async () => {
		const mockResponse: import("./types.js").OpenAIModelsListResponse = {
			object: "list",
			data: [{ id: "gpt-4", object: "model", created: 0, owned_by: "openai" }],
		}

		global.fetch = vi.fn().mockResolvedValue(
			new Response(JSON.stringify(mockResponse), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		)

		const result = await fetchModelsFromBackend(["sk-test-key"])

		expect(result).toEqual(mockResponse)
		expect(global.fetch).toHaveBeenCalledWith(
			expect.stringContaining("/models"),
			expect.objectContaining({
				headers: expect.objectContaining({
					Authorization: "Bearer sk-test-key",
					"User-Agent": expect.stringContaining("kimchi/"),
				}),
			}),
		)
	})

	it("throws ModelFetchError with isRetryable=false on 404", async () => {
		global.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 404, statusText: "Not Found" }))

		await expect(fetchModelsFromBackend(["sk-test-key"])).rejects.toThrow(ModelFetchError)

		try {
			await fetchModelsFromBackend(["sk-test-key"])
		} catch (err) {
			expect(err).toBeInstanceOf(ModelFetchError)
			expect((err as ModelFetchError).isRetryable).toBe(false)
			expect((err as ModelFetchError).statusCode).toBe(404)
		}
	})

	it("throws ModelFetchError with isRetryable=true on 429", async () => {
		global.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 429, statusText: "Too Many Requests" }))

		await expect(fetchModelsFromBackend(["sk-test-key"])).rejects.toThrow(ModelFetchError)

		try {
			await fetchModelsFromBackend(["sk-test-key"])
		} catch (err) {
			expect(err).toBeInstanceOf(ModelFetchError)
			expect((err as ModelFetchError).isRetryable).toBe(true)
			expect((err as ModelFetchError).statusCode).toBe(429)
		}
	})

	it("throws ModelFetchError with isRetryable=true on 5xx", async () => {
		global.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 500, statusText: "Internal Server Error" }))

		await expect(fetchModelsFromBackend(["sk-test-key"])).rejects.toThrow(ModelFetchError)

		try {
			await fetchModelsFromBackend(["sk-test-key"])
		} catch (err) {
			expect(err).toBeInstanceOf(ModelFetchError)
			expect((err as ModelFetchError).isRetryable).toBe(true)
			expect((err as ModelFetchError).statusCode).toBe(500)
		}
	})
})

// ---------------------------------------------------------------------------
// getModelsFromCache
// ---------------------------------------------------------------------------

describe("getModelsFromCache", () => {
	const originalEnv = process.env

	beforeEach(() => {
		vi.resetAllMocks()
		vi.mocked(readFileSync).mockReset()
		process.env = { ...originalEnv }
	})

	afterEach(() => {
		process.env = originalEnv
	})

	it("returns transformed OpenAI model list from valid cache", () => {
		process.env.KIMCHI_CODING_AGENT_DIR = "/fake/config/dir"

		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				providers: {
					"kimchi-dev": {
						models: [
							{ id: "model-a", name: "Model A", provider: "kimchi-dev" },
							{
								id: "model-b",
								name: "Model B",
								provider: "external",
								reasoning: true,
							},
						],
					},
				},
			}),
		)

		const result = getModelsFromCache()

		expect(result).toEqual({
			object: "list",
			data: [
				{ id: "model-a", object: "model", created: 0, owned_by: "kimchi-dev" },
				{ id: "model-b", object: "model", created: 0, owned_by: "external" },
			],
		})
	})

	it("throws ModelFetchError when cache file is missing", () => {
		process.env.KIMCHI_CODING_AGENT_DIR = "/nonexistent/path"

		vi.mocked(readFileSync).mockImplementation(() => {
			throw new Error("ENOENT: no such file")
		})

		expect(() => getModelsFromCache()).toThrow(ModelFetchError)
	})

	it("returns empty list when no models are cached", () => {
		process.env.KIMCHI_CODING_AGENT_DIR = "/fake/config/dir"

		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				providers: {
					"kimchi-dev": { models: [] },
				},
			}),
		)

		const result = getModelsFromCache()
		expect(result).toEqual({ object: "list", data: [] })
	})
})

// ---------------------------------------------------------------------------
// forwardChatCompletion
// ---------------------------------------------------------------------------

describe("forwardChatCompletion", () => {
	beforeEach(() => {
		vi.resetAllMocks()
	})

	it("forwards request with correct headers and body", async () => {
		const backendBody = JSON.stringify({ id: "chatcmpl-123", object: "chat.completion", model: "gpt-4" })
		global.fetch = vi.fn().mockResolvedValue(
			new Response(backendBody, {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		)

		const req = new Request("http://localhost:8787/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
		})

		const { forwardChatCompletion } = await import("./completions.js")
		const result = await forwardChatCompletion(req, { apiKeys: ["sk-test"], currentKeyIndex: 0 })

		expect(global.fetch).toHaveBeenCalledWith(
			expect.stringContaining("/chat/completions"),
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({
					Authorization: "Bearer sk-test",
					"User-Agent": expect.stringContaining("kimchi/"),
					"Content-Type": "application/json",
				}),
				body: expect.stringContaining("messages"),
			}),
		)
		expect(result.status).toBe(200)
		expect(result.headers.get("Content-Type")).toBe("application/json")
	})

	it("passes through SSE streaming response with text/event-stream", async () => {
		const sseChunks = 'data: {"id":"1"}\n\ndata: [DONE]\n\n'
		global.fetch = vi.fn().mockResolvedValue(
			new Response(sseChunks, {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			}),
		)

		const req = new Request("http://localhost:8787/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }], stream: true }),
		})

		const { forwardChatCompletion } = await import("./completions.js")
		const result = await forwardChatCompletion(req, { apiKeys: ["sk-test"], currentKeyIndex: 0 })

		expect(result.status).toBe(200)
		expect(result.headers.get("Content-Type")).toBe("text/event-stream")
		const text = await result.text()
		expect(text).toContain("data:")
	})

	it("preserves backend error status and response", async () => {
		const errorBody = JSON.stringify({ error: { message: "invalid api key", type: "invalid_request_error" } })
		global.fetch = vi.fn().mockResolvedValue(
			new Response(errorBody, {
				status: 401,
				headers: { "Content-Type": "application/json" },
			}),
		)

		const req = new Request("http://localhost:8787/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
		})

		const { forwardChatCompletion } = await import("./completions.js")
		const result = await forwardChatCompletion(req, { apiKeys: ["sk-test"], currentKeyIndex: 0 })

		expect(result.status).toBe(401)
		expect(result.headers.get("Content-Type")).toBe("application/json")
		const body = await result.json()
		// handleBackendError wraps non-OpenAI-error JSON or passes through OpenAI errors
		expect(body.error).toBeDefined()
		expect(body.error.message).toBeDefined()
		expect(body.error.type).toBeDefined()
	})

	it("maps 429 backend error to rate_limit_error", async () => {
		global.fetch = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ error: "rate limited" }), {
				status: 429,
				headers: { "Content-Type": "application/json" },
			}),
		)

		const req = new Request("http://localhost:8787/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
		})

		const { forwardChatCompletion } = await import("./completions.js")
		const result = await forwardChatCompletion(req, { apiKeys: ["sk-test"], currentKeyIndex: 0 })

		expect(result.status).toBe(429)
		const body = await result.json()
		expect(body.error.code).toBe("rate_limit_exceeded")
		expect(body.error.type).toBe("rate_limit_error")
	})

	it("maps 500 backend error to internal_error", async () => {
		global.fetch = vi.fn().mockResolvedValue(
			new Response("internal server error", {
				status: 500,
				headers: { "Content-Type": "text/plain" },
			}),
		)

		const req = new Request("http://localhost:8787/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
		})

		const { forwardChatCompletion } = await import("./completions.js")
		const result = await forwardChatCompletion(req, { apiKeys: ["sk-test"], currentKeyIndex: 0 })

		expect(result.status).toBe(500)
		const body = await result.json()
		expect(body.error.code).toBe("internal_error")
		expect(body.error.type).toBe("internal_error")
	})

	it("wraps non-JSON error body in OpenAI format", async () => {
		global.fetch = vi.fn().mockResolvedValue(
			new Response("gateway timeout", {
				status: 504,
				headers: { "Content-Type": "text/plain" },
			}),
		)

		const req = new Request("http://localhost:8787/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
		})

		const { forwardChatCompletion } = await import("./completions.js")
		const result = await forwardChatCompletion(req, { apiKeys: ["sk-test"], currentKeyIndex: 0 })

		expect(result.status).toBe(504)
		const body = await result.json()
		expect(body.error.message).toBe("gateway timeout")
		expect(body.error.code).toBe("bad_gateway")
		expect(body.error.type).toBe("api_error")
	})

	it("handles network errors and returns 502", async () => {
		global.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"))

		const req = new Request("http://localhost:8787/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
		})

		const { forwardChatCompletion } = await import("./completions.js")
		const result = await forwardChatCompletion(req, { apiKeys: ["sk-test"], currentKeyIndex: 0 })

		expect(result.status).toBe(502)
		const body = await result.json()
		expect(body.error.message).toContain("Failed to reach backend")
		expect(body.error.code).toBe("bad_gateway")
	})

	it("handles timeout errors", async () => {
		const timeoutError = new Error("The operation was aborted due to timeout")
		global.fetch = vi.fn().mockRejectedValue(timeoutError)

		const req = new Request("http://localhost:8787/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
		})

		const { forwardChatCompletion } = await import("./completions.js")
		const result = await forwardChatCompletion(req, { apiKeys: ["sk-test"], currentKeyIndex: 0 })

		expect(result.status).toBe(502)
		const body = await result.json()
		expect(body.error.message).toContain("timeout")
	})
})

// ---------------------------------------------------------------------------
// fetchModels (combined)
// ---------------------------------------------------------------------------

describe("fetchModels", () => {
	beforeEach(() => {
		vi.resetAllMocks()
		vi.mocked(readFileSync).mockReset()
	})

	it("returns backend data on successful fetch", async () => {
		const backendData: import("./types.js").OpenAIModelsListResponse = {
			object: "list",
			data: [{ id: "backend-model", object: "model", created: 0, owned_by: "backend" }],
		}

		global.fetch = vi.fn().mockResolvedValue(
			new Response(JSON.stringify(backendData), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		)

		const result = await fetchModels(["sk-test-key"])

		expect(result).toEqual(backendData)
		expect(global.fetch).toHaveBeenCalled()
	})

	it("falls back to cache when backend returns 404", async () => {
		global.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 404, statusText: "Not Found" }))

		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				providers: {
					"kimchi-dev": { models: [{ id: "cached-model", name: "Cached" }] },
				},
			}),
		)

		const result = await fetchModels(["sk-test-key"])

		expect(result.object).toBe("list")
		expect(result.data[0]?.id).toBe("cached-model")
	})

	it("falls back to cache when backend returns 429 (retryable)", async () => {
		global.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 429, statusText: "Too Many Requests" }))

		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				providers: {
					"kimchi-dev": { models: [{ id: "fallback-model", name: "Fallback" }] },
				},
			}),
		)

		const result = await fetchModels(["sk-test-key"])

		expect(result.data[0]?.id).toBe("fallback-model")
	})
})

// ---------------------------------------------------------------------------
// KeyRotator — rotation in forwardChatCompletion
// ---------------------------------------------------------------------------

describe("forwardChatCompletion key rotation", () => {
	beforeEach(() => {
		vi.resetAllMocks()
	})

	it("rotates to second key when first returns 429", async () => {
		let callCount = 0
		global.fetch = vi.fn().mockImplementation(() => {
			callCount++
			if (callCount === 1) {
				return Promise.resolve(new Response(null, { status: 429, statusText: "Too Many Requests" }))
			}
			return Promise.resolve(
				new Response(JSON.stringify({ id: "ok", object: "chat.completion", model: "gpt-4" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
		})

		const req = new Request("http://localhost:8787/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
		})

		const { forwardChatCompletion } = await import("./completions.js")
		const result = await forwardChatCompletion(req, {
			apiKeys: ["sk-first", "sk-second"],
			currentKeyIndex: 0,
		})

		expect(callCount).toBe(2)
		expect(result.status).toBe(200)
	})

	it("returns 429 when all keys return 429", async () => {
		global.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 429, statusText: "Too Many Requests" }))

		const req = new Request("http://localhost:8787/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
		})

		const { forwardChatCompletion } = await import("./completions.js")
		const result = await forwardChatCompletion(req, {
			apiKeys: ["sk-first", "sk-second"],
			currentKeyIndex: 0,
		})

		expect(result.status).toBe(429)
		const body = await result.json()
		expect(body.error.code).toBe("rate_limit_exceeded")
	})

	it("rotates on network error and succeeds on second key", async () => {
		let callCount = 0
		global.fetch = vi.fn().mockImplementation(() => {
			callCount++
			if (callCount === 1) {
				return Promise.reject(new Error("ECONNREFUSED"))
			}
			return Promise.resolve(
				new Response(JSON.stringify({ id: "ok", object: "chat.completion", model: "gpt-4" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
		})

		const req = new Request("http://localhost:8787/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
		})

		const { forwardChatCompletion } = await import("./completions.js")
		const result = await forwardChatCompletion(req, {
			apiKeys: ["sk-first", "sk-second"],
			currentKeyIndex: 0,
		})

		expect(callCount).toBe(2)
		expect(result.status).toBe(200)
	})
})

// ---------------------------------------------------------------------------
// KeyRotator — rotation in fetchModelsFromBackend
// ---------------------------------------------------------------------------

describe("fetchModelsFromBackend key rotation", () => {
	beforeEach(() => {
		vi.resetAllMocks()
		vi.mocked(readFileSync).mockReset()
		vi.mocked(readFileSync).mockReturnValue(
			JSON.stringify({
				providers: {
					"kimchi-dev": { models: [{ id: "fallback-model", name: "Fallback" }] },
				},
			}),
		)
	})

	it("rotates to second key when first returns 429", async () => {
		let callCount = 0
		global.fetch = vi.fn().mockImplementation(() => {
			callCount++
			if (callCount === 1) {
				return Promise.resolve(new Response(null, { status: 429, statusText: "Too Many Requests" }))
			}
			return Promise.resolve(
				new Response(
					JSON.stringify({
						object: "list",
						data: [{ id: "backend-model", object: "model", created: 0, owned_by: "backend" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			)
		})

		const result = await fetchModelsFromBackend(["sk-first", "sk-second"])

		expect(callCount).toBe(2)
		expect(result.data[0].id).toBe("backend-model")
	})

	it("falls back to cache when all keys return 429", async () => {
		global.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 429, statusText: "Too Many Requests" }))

		const result = await fetchModels(["sk-first", "sk-second"])

		expect(result.data[0].id).toBe("fallback-model")
	})

	it("rotates on network error and succeeds on second key", async () => {
		let callCount = 0
		global.fetch = vi.fn().mockImplementation(() => {
			callCount++
			if (callCount === 1) {
				return Promise.reject(new Error("ECONNREFUSED"))
			}
			return Promise.resolve(
				new Response(
					JSON.stringify({
						object: "list",
						data: [{ id: "backend-model", object: "model", created: 0, owned_by: "backend" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			)
		})

		const result = await fetchModelsFromBackend(["sk-first", "sk-second"])

		expect(callCount).toBe(2)
		expect(result.data[0].id).toBe("backend-model")
	})
})

// ---------------------------------------------------------------------------
// KeyRotator
// ---------------------------------------------------------------------------

import { createKeyRotator } from "./key-rotator.js"

describe("createKeyRotator", () => {
	it("currentKey returns the key at current index (starts at 0)", () => {
		const rotator = createKeyRotator(["key-a", "key-b", "key-c"])
		expect(rotator.currentKey()).toBe("key-a")
	})

	it("rotate() advances index modulo length", () => {
		const rotator = createKeyRotator(["key-a", "key-b", "key-c"])
		rotator.rotate()
		expect(rotator.currentKey()).toBe("key-b")
		rotator.rotate()
		expect(rotator.currentKey()).toBe("key-c")
		rotator.rotate()
		expect(rotator.currentKey()).toBe("key-a") // wraps around
	})

	it("reset() returns to first key", () => {
		const rotator = createKeyRotator(["key-a", "key-b"])
		rotator.rotate()
		rotator.rotate()
		rotator.reset()
		expect(rotator.currentKey()).toBe("key-a")
	})

	it("shouldRotate returns true for retryable status codes", () => {
		const rotator = createKeyRotator(["key-a"])
		for (const code of [429, 401, 403, 402, 500, 502, 503, 504]) {
			expect(rotator.shouldRotate(code)).toBe(true)
		}
	})

	it("shouldRotate returns false for non-retryable status codes", () => {
		const rotator = createKeyRotator(["key-a"])
		for (const code of [200, 201, 400, 404, 422]) {
			expect(rotator.shouldRotate(code)).toBe(false)
		}
	})

	it("withRotation succeeds on first key with 200 response", async () => {
		const rotator = createKeyRotator(["key-a", "key-b"])
		const result = await rotator.withRotation(async (key) => {
			expect(key).toBe("key-a")
			return new Response("ok", { status: 200 })
		})
		expect(result.status).toBe(200)
	})

	it("withRotation retries on 429 and succeeds on second key", async () => {
		const rotator = createKeyRotator(["key-a", "key-b"])
		let attempts = 0

		const result = await rotator.withRotation(async (key) => {
			attempts++
			if (attempts === 1) {
				expect(key).toBe("key-a")
				return new Response("rate limited", { status: 429 })
			}
			expect(key).toBe("key-b")
			return new Response("ok", { status: 200 })
		})

		expect(attempts).toBe(2)
		expect(result.status).toBe(200)
	})

	it("withRotation exhausts all keys and returns last error response", async () => {
		const rotator = createKeyRotator(["key-a", "key-b", "key-c"])
		let attempts = 0

		const result = await rotator.withRotation(async (key) => {
			attempts++
			return new Response(`error on ${key}`, { status: 429 })
		})

		expect(attempts).toBe(3)
		expect(result.status).toBe(429)
		// After exhausting all keys, rotator is left at last key
		expect(rotator.currentKey()).toBe("key-a")
	})

	it("withRotation handles network errors by rotating to next key", async () => {
		const rotator = createKeyRotator(["key-a", "key-b"])
		let attempts = 0

		const result = await rotator.withRotation(async (key) => {
			attempts++
			if (attempts === 1) {
				expect(key).toBe("key-a")
				throw new Error("ECONNREFUSED")
			}
			expect(key).toBe("key-b")
			return new Response("ok", { status: 200 })
		})

		expect(attempts).toBe(2)
		expect(result.status).toBe(200)
	})

	it("withRotation throws last network error when all keys fail with thrown errors", async () => {
		const rotator = createKeyRotator(["key-a", "key-b"])
		let attempts = 0

		await expect(
			rotator.withRotation(async (key) => {
				attempts++
				throw new Error(`network error on ${key}`)
			}),
		).rejects.toThrow("network error on key-b")

		expect(attempts).toBe(2)
	})

	it("reset brings back to first key after rotation", () => {
		const rotator = createKeyRotator(["first", "second"])
		rotator.rotate()
		expect(rotator.currentKey()).toBe("second")
		rotator.reset()
		expect(rotator.currentKey()).toBe("first")
	})

	it("throws when created with empty keys array", () => {
		expect(() => createKeyRotator([])).toThrow("At least one API key is required")
	})
})
