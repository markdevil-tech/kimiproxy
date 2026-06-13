/**
 * OpenAI-compatible error mapping for the LLM proxy server.
 *
 * Handles three edge cases:
 * 1. Network errors / timeouts — map to OpenAI error format
 * 2. Invalid JSON from backend — map to OpenAI error format
 * 3. Backend returns non-2xx with non-OpenAI body — transform to OpenAI format
 */

import type { OpenAIErrorResponse } from "./types.js"

// ---------------------------------------------------------------------------
// Status code → type/code mapping
// ---------------------------------------------------------------------------

interface StatusMapping {
	type: string
	code: string | null
}

function getStatusMapping(status: number): StatusMapping {
	switch (status) {
		case 401:
			return { type: "invalid_request_error", code: "invalid_api_key" }
		case 403:
			return { type: "invalid_request_error", code: "permission_denied" }
		case 429:
			return { type: "rate_limit_error", code: "rate_limit_exceeded" }
		case 500:
			return { type: "internal_error", code: "internal_error" }
		case 502:
		case 503:
		case 504:
			return { type: "api_error", code: "bad_gateway" }
		default:
			return { type: "proxy_error", code: null }
	}
}

// ---------------------------------------------------------------------------
// createProxyErrorResponse
// ---------------------------------------------------------------------------

export interface ProxyErrorOptions {
	message: string
	status: number
	type?: string
	code?: string | null
}

/**
 * Build an OpenAI-compatible error Response.
 *
 * @param options.message  Human-readable error message
 * @param options.status   HTTP status code to return
 * @param options.type     Error type (default: inferred from status)
 * @param options.code     Error code (default: inferred from status, or null)
 */
export function createProxyErrorResponse(options: ProxyErrorOptions): Response {
	const mapping = getStatusMapping(options.status)
	const type = options.type ?? mapping.type
	const code = options.code !== undefined ? options.code : mapping.code

	const body: OpenAIErrorResponse = {
		error: {
			message: options.message,
			type,
			param: null,
			code,
		},
	}

	return new Response(JSON.stringify(body), {
		status: options.status,
		headers: {
			"Content-Type": "application/json",
		},
	})
}

// ---------------------------------------------------------------------------
// handleBackendError
// ---------------------------------------------------------------------------

/**
 * Convert a backend error response to OpenAI-compatible format.
 *
 * 1. If the response body is already an OpenAI error (has `error` property), pass it through.
 * 2. If the body is valid JSON but not an OpenAI error, wrap it in OpenAI error format.
 * 3. If the body is not valid JSON, create a generic error based on status code.
 *
 * @param backendResponse  The non-ok response from the backend
 */
export async function handleBackendError(backendResponse: Response): Promise<Response> {
	const status = backendResponse.status

	// Try to read and parse the response body
	let rawText: string
	try {
		rawText = await backendResponse.text()
	} catch {
		// Body couldn't be read — use status-based fallback
		const mapping = getStatusMapping(status)
		return createProxyErrorResponse({
			message: `Backend request failed with status ${status}`,
			status,
			type: mapping.type,
			code: mapping.code,
		})
	}

	// Try to parse as JSON
	let parsed: unknown
	try {
		parsed = JSON.parse(rawText)
	} catch {
		// Not JSON — wrap raw text in OpenAI error format
		const mapping = getStatusMapping(status)
		return createProxyErrorResponse({
			message: rawText || `Backend request failed with status ${status}`,
			status,
			type: mapping.type,
			code: mapping.code,
		})
	}

	// Check if it's already an OpenAI error shape
	if (
		typeof parsed === "object" &&
		parsed !== null &&
		"error" in parsed &&
		typeof (parsed as Record<string, unknown>).error === "object"
	) {
		// Already OpenAI error format — pass through with original status
		return new Response(rawText, {
			status,
			headers: {
				"Content-Type": "application/json",
			},
		})
	}

	// Valid JSON but not OpenAI error — wrap it
	const mapping = getStatusMapping(status)
	let message: string

	if (typeof parsed === "object" && parsed !== null) {
		// Try to extract a message from the error object
		const obj = parsed as Record<string, unknown>
		message = String(obj.message ?? obj.error ?? JSON.stringify(parsed))
	} else {
		message = String(parsed)
	}

	return createProxyErrorResponse({
		message,
		status,
		type: mapping.type,
		code: mapping.code,
	})
}
