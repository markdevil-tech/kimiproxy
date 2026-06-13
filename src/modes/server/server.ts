/**
 * LLM Proxy Server
 *
 * Starts an OpenAI-compatible HTTP proxy server that forwards requests to the Kimchi backend.
 * This module is the entry point for the `kimchi serve` subcommand.
 */

import { forwardChatCompletion } from "./completions.js"
import { fetchModels } from "./models.js"
import type { ChatCompletionRequest, ChatCompletionResponse, OpenAIErrorResponse, ServerContext } from "./types.js"

// Re-export shared types so consumers only need to import from server.ts
export type {
	ChatCompletionMessage,
	ChatCompletionRequest,
	ChatCompletionResponse,
	OpenAIModel,
	OpenAIError,
	OpenAIErrorResponse,
	OpenAIModelsListResponse,
} from "./types.js"

export interface ServerOptions {
	port: string
	host: string
	apiKeys: string[]
}

export interface ServerHandle {
	stop: () => Promise<void>
	port: number
	host: string
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function makeOpenAIError(
	message: string,
	type = "internal_error",
	code: string | null = null,
): OpenAIErrorResponse {
	return {
		error: {
			message,
			type,
			param: null,
			code,
		},
	}
}

export function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
	return new Response(JSON.stringify(body), {
		...init,
		headers: {
			"Content-Type": "application/json",
			...init.headers,
		},
	})
}

const CORS_HEADERS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type, Authorization",
}

function addCorsHeaders(init: ResponseInit): ResponseInit {
	return {
		...init,
		headers: {
			...(typeof init.headers === "object" && init.headers !== null ? init.headers : {}),
			...CORS_HEADERS,
		},
	}
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleModels(ctx: ServerContext): Promise<Response> {
	try {
		const models = await fetchModels(ctx.apiKeys)
		return jsonResponse(models, { status: 200 })
	} catch (err) {
		const message = err instanceof Error ? err.message : "Failed to fetch models"
		return jsonResponse(makeOpenAIError(message, "internal_error", null), {
			status: 500,
		})
	}
}

async function handleChatCompletions(req: Request, ctx: ServerContext): Promise<Response> {
	return forwardChatCompletion(req, ctx)
}

async function handleHealth(): Promise<Response> {
	return jsonResponse({ status: "ok" }, { status: 200 })
}

async function handleNotFound(): Promise<Response> {
	return jsonResponse(makeOpenAIError("Not found", "not_found", null), {
		status: 404,
	})
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

export async function parseBody(req: Request): Promise<Record<string, unknown> | null> {
	if (req.method === "GET" || req.method === "OPTIONS") return null
	const contentType = req.headers.get("content-type") ?? ""
	if (!contentType.includes("application/json")) return null
	try {
		return (await req.json()) as Record<string, unknown>
	} catch {
		return null
	}
}

export function extractBearerToken(req: Request): string | null {
	const auth = req.headers.get("authorization") ?? ""
	if (auth.startsWith("Bearer ")) {
		return auth.slice(7)
	}
	return null
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

/**
 * Start the LLM proxy server.
 *
 * @param options.port  Port to listen on (default: "8787")
 * @param options.host  Host to bind to (default: "127.0.0.1")
 * @param options.apiKeys  API key(s) to use for backend authentication
 */
export async function startServer(options: ServerOptions): Promise<ServerHandle> {
	const port = Number.parseInt(options.port, 10) || 8787
	const host = options.host || "127.0.0.1"
	const apiKeys = options.apiKeys.length > 0 ? options.apiKeys : [""]

	const ctx: ServerContext = {
		apiKeys,
		currentKeyIndex: 0,
	}

	const server = Bun.serve({
		port,
		hostname: host,
		fetch: async (req: Request): Promise<Response> => {
			// CORS preflight
			if (req.method === "OPTIONS") {
				return new Response(null, { status: 204, headers: CORS_HEADERS })
			}

			const url = new URL(req.url)
			const path = url.pathname

			// Attach parsed context for handlers
			const enrichedReq = req as Request & { context: ServerContext }
			enrichedReq.context = ctx

			// Skip parseBody for /v1/chat/completions — forwardChatCompletion reads req.text() directly
			let body: Record<string, unknown> | null = null
			if (path !== "/v1/chat/completions") {
				try {
					body = await parseBody(req)
				} catch {
					// malformed body — let individual handlers decide
				}
			}

			// Route dispatch
			let response: Response
			try {
				if (path === "/v1/models" && req.method === "GET") {
					response = await handleModels(ctx)
				} else if (path === "/v1/chat/completions" && req.method === "POST") {
					response = await handleChatCompletions(req, ctx)
				} else if (path === "/health" && req.method === "GET") {
					response = await handleHealth()
				} else {
					response = await handleNotFound()
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : "Internal server error"
				response = jsonResponse(makeOpenAIError(message, "internal_error", null), {
					status: 500,
				})
			}

			// Add CORS headers to all responses
			return new Response(response.body, addCorsHeaders({ status: response.status }))
		},
	})

	console.log(`[server] Listening on http://${host}:${port}`)

	return {
		port: server.port,
		host: server.hostname,
		stop: async () => {
			server.stop()
			console.log("[server] Stopped")
		},
	}
}
