import { readFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { loadConfig } from "../config.js"

interface ServerOptions {
	port: string
	host: string
	apiKeys: string[]
}

interface ServeFlags {
	port: { type: "string"; short: "p"; default: "8787" }
	host: { type: "string"; default: "127.0.0.1" }
	"api-keys": { type: "string"; short: "k" }
	"api-keys-file": { type: "string" }
}

const SERVE_FLAGS: ServeFlags = {
	port: { type: "string", short: "p", default: "8787" },
	host: { type: "string", default: "127.0.0.1" },
	"api-keys": { type: "string", short: "k" },
	"api-keys-file": { type: "string" },
}

/**
 * Load API keys from the configured sources in priority order:
 *   1. --api-keys flag (comma-separated)
 *   2. --api-keys-file (one key per line)
 *   3. loadConfig().apiKey
 *   4. KIMCHI_API_KEY env var
 */
function loadApiKeys(options: {
	apiKeysFlag?: string
	apiKeysFileFlag?: string
}): string[] {
	if (options.apiKeysFlag) {
		return options.apiKeysFlag
			.split(",")
			.map((k) => k.trim())
			.filter((k) => k.length > 0)
	}

	if (options.apiKeysFileFlag) {
		try {
			const content = readFileSync(options.apiKeysFileFlag, "utf-8")
			return content
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.length > 0 && !line.startsWith("#"))
		} catch {
			console.error(`kimchi serve: failed to read api-keys-file: ${options.apiKeysFileFlag}`)
			return []
		}
	}

	const config = loadConfig()
	if (config.apiKey) {
		return [config.apiKey]
	}

	const envKey = process.env.KIMCHI_API_KEY
	if (envKey) {
		return [envKey]
	}

	return []
}

export async function runServe(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		options: SERVE_FLAGS,
		allowPositionals: false,
		strict: true,
	} as unknown as Parameters<typeof parseArgs>[0])

	const apiKeys = loadApiKeys({
		apiKeysFlag: values["api-keys"] as string | undefined,
		apiKeysFileFlag: values["api-keys-file"] as string | undefined,
	})

	if (apiKeys.length === 0) {
		console.error("kimchi serve: no API key available")
		console.error("")
		console.error("Provide an API key via one of:")
		console.error("  --api-keys <key>            Comma-separated list of keys")
		console.error("  --api-keys-file <path>      File with one key per line")
		console.error("  kimchi config set apiKey    Set in config file")
		console.error("  KIMCHI_API_KEY              Environment variable")
		return 1
	}

	const port = (values.port as string | undefined) ?? "8787"
	const host = (values.host as string | undefined) ?? "127.0.0.1"

	// Dynamically import the server module to avoid a hard dependency during typecheck.
	// The server module will be created in a follow-up step.
	const { startServer } = await import("../modes/server/server.js")

	let server: { stop: () => Promise<void> } | undefined

	const shutdown = async (): Promise<void> => {
		console.log("\nkimchi serve: shutting down…")
		if (server) {
			await server.stop()
		}
		process.exit(0)
	}

	process.on("SIGINT", shutdown)
	process.on("SIGTERM", shutdown)

	try {
		server = await startServer({ port, host, apiKeys })
	} catch (err) {
		console.error(`kimchi serve: failed to start server — ${(err as Error).message}`)
		return 1
	}

	console.log(`Server running at http://${host}:${port}`)

	// Keep the process alive until the server is stopped
	await new Promise(() => {})
	return 0
}

runServe.parseArgs = SERVE_FLAGS
