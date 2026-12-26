import type {
	StructuredLLM,
	StructuredRequest,
	StructuredResponse,
} from "../../src/server/ai/types.ts";

export interface RecordingLlm extends StructuredLLM {
	/** Every request made, exactly as the caller built it. */
	requests: StructuredRequest[];
	/** All the text one request carried to the provider. */
	sent(index?: number): string;
}

type Answer = unknown | ((request: StructuredRequest) => unknown);

/**
 * Stands in for a provider at the one interface the product uses, and keeps what it is sent. The
 * mock upstream proves the wiring over HTTP; this shows the words, which that mock never stores.
 * Answers are handed out in order; the last one repeats.
 */
export function recordingLlm(...answers: Answer[]): RecordingLlm {
	const requests: StructuredRequest[] = [];
	return {
		provider: "openai-compatible",
		model: "recorded-model",
		requests,
		sent(index = 0) {
			const request = requests[index];
			if (request === undefined) throw new Error(`No request number ${index} was made`);
			return `${request.system}\n${request.prompt}`;
		},
		async generate(request): Promise<StructuredResponse> {
			requests.push(request);
			request.signal?.throwIfAborted();
			const answer = answers[Math.min(requests.length, answers.length) - 1];
			if (answer instanceof Error) throw answer;
			return {
				value: typeof answer === "function" ? answer(request) : answer,
				model: "recorded-model",
				usage: { inputTokens: 120, outputTokens: 40 },
			};
		},
		async probe() {},
		async listModels() {
			return ["recorded-model"];
		},
	};
}
