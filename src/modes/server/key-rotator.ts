/**
 * API Key Rotator for the LLM proxy server.
 *
 * Provides automatic rotation across multiple API keys when requests fail
 * with retryable status codes (rate limit, auth errors, server errors) or
 * network errors.
 */

import { createProxyErrorResponse } from "./errors.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface KeyRotator {
	/** Get the current active key. */
	currentKey(): string

	/** Move to the next key (wraps around to 0 when at end). */
	rotate(): void

	/** Reset to the first key. */
	reset(): void

	/** Check if a given status code should trigger rotation. */
	shouldRotate(statusCode: number): boolean

	/**
	 * Execute a function with automatic rotation on failure.
	 *
	 * - Tries fn(currentKey()).
	 * - If fn throws or returns a Response with shouldRotate(status), rotate
	 *   and retry with the next key.
	 * - If all keys are exhausted, return the last error response (do not throw).
	 * - Network errors (thrown errors) also trigger rotation and retry.
	 */
	withRotation<T>(fn: (key: string) => Promise<T>): Promise<T>
}

export function createKeyRotator(apiKeys: string[]): KeyRotator {
	if (apiKeys.length === 0) {
		throw new Error("At least one API key is required")
	}

	let index = 0

	return {
		currentKey() {
			return apiKeys[index] ?? ""
		},

		rotate() {
			index = (index + 1) % apiKeys.length
		},

		reset() {
			index = 0
		},

		shouldRotate(statusCode: number): boolean {
			// 429 rate limit, 401 unauthorized, 403 forbidden, 402 payment required
			// 500-504 server errors
			return statusCode === 429 || statusCode === 401 || statusCode === 403 || statusCode === 402 || statusCode >= 500
		},

		async withRotation<T>(fn: (key: string) => Promise<T>): Promise<T> {
			const totalKeys = apiKeys.length
			let lastError: unknown = null

			for (let attempt = 0; attempt < totalKeys; attempt++) {
				const key = this.currentKey()

				try {
					const result = await fn(key)

					// Check if result is a Response with a retryable status
					if (result instanceof Response && this.shouldRotate(result.status)) {
						lastError = result
						this.rotate()
						continue
					}

					// Success or non-retryable Response
					return result
				} catch (err) {
					// Network error, timeout, or any thrown error — rotate and retry
					lastError = err
					this.rotate()
				}
			}

			// All keys exhausted — return last error response if available,
			// otherwise throw the last thrown error
			if (lastError instanceof Response) {
				return lastError as T
			}
			throw lastError
		},
	}
}
