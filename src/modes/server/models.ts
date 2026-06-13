/**
 * Model fetching for the LLM proxy server.
 *
 * Attempts to fetch the model list from the Kimchi backend, falling back
 * to the locally cached models.json if the backend is unavailable.
 */

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { getVersion } from "../../utils.js"
import { createKeyRotator } from "./key-rotator.js"
import type { OpenAIModel, OpenAIModelsListResponse } from "./types.js"

// ---------------------------------------------------------------------------
// Backend URL
// ---------------------------------------------------------------------------

const BACKEND_BASE = "https://llm.kimchi.dev/openai/v1"

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class ModelFetchError extends Error {
	constructor(
		message: string,
		public readonly statusCode: number | null,
		public readonly isRetryable: boolean,
	) {
		super(message)
		this.name = "ModelFetchError"
	}
}

// ---------------------------------------------------------------------------
// Model list from backend
// ---------------------------------------------------------------------------

/**
 * Fetch the model list from the Kimchi backend using key rotation.
 */
export async function fetchModelsFromBackend(apiKeys: string[]): Promise<OpenAIModelsListResponse> {
	const userAgent = `kimchi/${getVersion()}`

	const rotator = createKeyRotator(apiKeys)

	let response: Response
	try {
		response = await rotator.withRotation(async (apiKey) => {
			const res = await fetch(`${BACKEND_BASE}/models`, {
				method: "GET",
				headers: {
					Authorization: `Bearer ${apiKey}`,
					"User-Agent": userAgent,
				},
				signal: AbortSignal.timeout(10_000),
			})
			return res
		})
	} catch (err) {
		// All keys exhausted — surface as retryable so caller falls back to cache
		const statusCode = err instanceof Response ? (err as Response).status : null
		throw new ModelFetchError(
			`All API keys exhausted${err instanceof Error ? `: ${err.message}` : ""}`,
			statusCode,
			true,
		)
	}

	if (response.ok) {
		const body = (await response.json()) as OpenAIModelsListResponse
		return body
	}

	// 404 means the endpoint doesn't exist on the backend — fall back to cache
	if (response.status === 404) {
		throw new ModelFetchError("Backend /models endpoint not found", 404, false)
	}

	// Retryable: rate limit, auth issues, server errors
	const isRetryable =
		response.status === 429 ||
		response.status === 401 ||
		response.status === 403 ||
		response.status === 402 ||
		response.status >= 500

	throw new ModelFetchError(`Backend returned ${response.status} ${response.statusText}`, response.status, isRetryable)
}

// ---------------------------------------------------------------------------
// Model list from local cache
// ---------------------------------------------------------------------------

interface LocalModel {
	id: string
	name: string
	reasoning?: boolean
	input?: string[]
	contextWindow?: number
	maxTokens?: number
	cost?: {
		input: number
		output: number
		cacheRead: number
		cacheWrite: number
	}
	provider?: string
}

interface LocalModelsCache {
	providers?: {
		"kimchi-dev"?: {
			baseUrl?: string
			apiKey?: string
			api?: string
			authHeader?: boolean
			headers?: Record<string, string>
			models?: LocalModel[]
		}
	}
}

/**
 * Read the locally cached models.json and transform it to OpenAI format.
 */
export function getModelsFromCache(): OpenAIModelsListResponse {
	const configDir = process.env.KIMCHI_CODING_AGENT_DIR ?? resolve(homedir(), ".config", "kimchi-coding-agent")

	const cachePath = resolve(configDir, "models.json")

	let cache: LocalModelsCache
	try {
		cache = JSON.parse(readFileSync(cachePath, "utf8"))
	} catch (err) {
		throw new ModelFetchError(
			`Failed to read models cache at ${cachePath}: ${err instanceof Error ? err.message : String(err)}`,
			null,
			false,
		)
	}

	const kimchiModels = cache.providers?.["kimchi-dev"]?.models ?? []

	const openaiModels: OpenAIModel[] = kimchiModels.map((model) => ({
		id: model.id,
		object: "model" as const,
		created: 0,
		owned_by: model.provider ?? "kimchi-dev",
	}))

	return {
		object: "list",
		data: openaiModels,
	}
}

// ---------------------------------------------------------------------------
// Combined fetch with fallback
// ---------------------------------------------------------------------------

/**
 * Attempt to fetch models from the backend with key rotation;
 * fall back to the local cache if the backend is unavailable.
 */
export async function fetchModels(apiKeys: string[]): Promise<OpenAIModelsListResponse> {
	try {
		return await fetchModelsFromBackend(apiKeys)
	} catch (backendError) {
		if (backendError instanceof ModelFetchError && !backendError.isRetryable) {
			// Non-retryable (e.g. 404) — use the local cache
			return getModelsFromCache()
		}
		// Retryable error (5xx, network timeout, etc.) — also fall back to cache
		// rather than surfacing a retry error to the client for model listing
		return getModelsFromCache()
	}
}
