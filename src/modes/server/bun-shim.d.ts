/**
 * Minimal type shim for the Bun global, used by server.ts.
 * Avoids pulling in @types/bun or bun-types which conflict with vitest fetch mocks.
 */

interface BunServeOptions {
	port: number
	hostname: string
	fetch: (req: Request) => Response | Promise<Response>
}

interface BunServer {
	port: number
	hostname: string
	stop(): void
}

declare const Bun: {
	serve(options: BunServeOptions): BunServer
}
