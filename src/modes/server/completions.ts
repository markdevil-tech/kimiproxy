/**
 * Chat completions forwarding for the LLM proxy server.
 *
 * Forwards chat completion requests to the Kimchi backend and passes
 * responses (streaming or non-streaming) back to the client.
 * Error responses are normalized to OpenAI-compatible format.
 */

import { getVersion } from "../../utils.js"
import { createProxyErrorResponse, handleBackendError } from "./errors.js"
import { createKeyRotator } from "./key-rotator.js"
import type { ServerContext } from "./types.js"

const BACKEND_BASE = "https://llm.kimchi.dev/openai/v1"

/**
 * Forward a chat completion request to the Kimchi backend.
 *
 * @param req  The incoming request (body will be read and forwarded)
 * @param ctx  Server context containing API keys
 * @returns The response from the backend, passed through transparently
 */
export async function forwardChatCompletion(req: Request, ctx: ServerContext): Promise<Response> {
	const userAgent = `kimchi/${getVersion()}`

	// Read the request body to forward
	const body = await req.text()

	const rotator = createKeyRotator(ctx.apiKeys)

	let backendResponse: Response
	try {
		backendResponse = await rotator.withRotation(async (apiKey) => {
			const response = await fetch(`${BACKEND_BASE}/chat/completions`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${apiKey}`,
					"User-Agent": userAgent,
				},
				body,
				signal: AbortSignal.timeout(60_000),
			})
			// Return the Response regardless of status — withRotation checks shouldRotate()
			return response
		})
	} catch (err) {
		// All keys exhausted — if last error was a thrown error (not a Response)
		const message = err instanceof Error ? err.message : "Network error"
		return createProxyErrorResponse({
			message: `Failed to reach backend: ${message}`,
			status: 502,
			type: "api_error",
			code: "bad_gateway",
		})
	}

	// Handle non-2xx responses with OpenAI-compatible error mapping
	if (!backendResponse.ok) {
		return handleBackendError(backendResponse)
	}

	// Extract Content-Type to preserve for streaming (text/event-stream) or JSON
	const contentType = backendResponse.headers.get("Content-Type") ?? "application/json"

	return new Response(backendResponse.body, {
		status: backendResponse.status,
		headers: {
			"Content-Type": contentType,
		},
	})
}
