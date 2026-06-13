/**
 * Shared types for the LLM proxy server.
 */

export interface OpenAIError {
	message: string
	type: string
	param: null
	code: string | null
}

export interface OpenAIErrorResponse {
	error: OpenAIError
}

export interface OpenAIModel {
	id: string
	object: "model"
	created: number
	owned_by: string
}

export interface OpenAIModelsListResponse {
	object: "list"
	data: OpenAIModel[]
}

export interface ChatCompletionMessage {
	role: "system" | "user" | "assistant"
	content: string
}

export interface ChatCompletionRequest {
	model: string
	messages: ChatCompletionMessage[]
	stream?: boolean
	temperature?: number
	top_p?: number
	n?: number
	stop?: string | string[]
	max_tokens?: number
	presence_penalty?: number
	frequency_penalty?: number
	user?: string
}

export interface ChatCompletionChoice {
	index: number
	message: ChatCompletionMessage
	finish_reason: "stop" | "length"
}

export interface ChatCompletionResponse {
	id: string
	object: "chat.completion"
	created: number
	model: string
	choices: ChatCompletionChoice[]
	usage?: {
		prompt_tokens: number
		completion_tokens: number
		total_tokens: number
	}
}

export interface ServerContext {
	apiKeys: string[]
	currentKeyIndex: number
}
