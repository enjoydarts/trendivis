type ProviderName = 'jquants' | 'eodhd';
type ProviderErrorCode =
	| 'invalid_request'
	| 'invalid_response'
	| 'budget_exhausted'
	| 'authentication'
	| 'rate_limited'
	| 'http_error'
	| 'transport_error';

export class ProviderError extends Error {
	readonly provider: ProviderName;
	readonly code: ProviderErrorCode;
	readonly status?: number;
	readonly retryAfter?: string;

	constructor(
		provider: ProviderName,
		code: ProviderErrorCode,
		message: string,
		status?: number,
		retryAfter?: string
	) {
		super(message);
		this.name = 'ProviderError';
		this.provider = provider;
		this.code = code;
		this.status = status;
		this.retryAfter = retryAfter;
	}
}

const responseLimit = 16 * 1024 * 1024;
const requestTimeout = 15_000;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export interface MarketDataResponseOptions {
	responseType?: 'json' | 'text';
	timeoutMs?: number;
}

export function isProviderSession(value: unknown): value is string {
	if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) || value.startsWith('0000-')) {
		return false;
	}
	const time = Date.parse(value);
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

async function boundedJson(response: Response): Promise<unknown> {
	const text = await boundedText(response);
	return JSON.parse(text);
}

async function boundedText(response: Response): Promise<string> {
	if (!response.body) throw new Error('Empty provider response');
	const reader = response.body.getReader();
	const decoder = new TextDecoder('utf-8', { fatal: true });
	let size = 0;
	let data = '';
	try {
		for (;;) {
			const part = await reader.read();
			if (part.done) break;
			size += part.value.byteLength;
			if (size > responseLimit) {
				await reader.cancel();
				throw new Error('Response exceeded the size limit');
			}
			data += decoder.decode(part.value, { stream: true });
		}
		return data + decoder.decode();
	} finally {
		reader.releaseLock();
	}
}

export function marketDataRequest(
	provider: ProviderName,
	origin: string,
	maxCalls: number,
	fetchImpl: typeof fetch = globalThis.fetch
) {
	if (!Number.isSafeInteger(maxCalls) || maxCalls < 1 || maxCalls > 1000) {
		throw new ProviderError(provider, 'invalid_request', 'Use a request budget from 1 to 1000');
	}
	let used = 0;
	return async (
		url: URL,
		headers?: HeadersInit,
		options: MarketDataResponseOptions = {}
	): Promise<unknown | string> => {
		if (url.origin !== origin || url.protocol !== 'https:' || url.username || url.password) {
			throw new ProviderError(provider, 'invalid_request', 'Use the configured provider endpoint');
		}
		if (used >= maxCalls) {
			throw new ProviderError(provider, 'budget_exhausted', 'Provider request budget exhausted');
		}
		used++;
		let response: Response;
		try {
			response = await fetchImpl(url, {
				method: 'GET',
				headers,
				// Keep authenticated requests on the configured origin on older Workers runtimes.
				redirect: 'manual',
				signal: AbortSignal.timeout(options.timeoutMs ?? requestTimeout)
			});
			if (
				response.redirected ||
				response.status === 0 ||
				response.type === 'opaque' ||
				response.type === 'opaqueredirect' ||
				redirectStatuses.has(response.status)
			) {
				void response.body?.cancel().catch(() => undefined);
				throw new Error('Unexpected provider response');
			}
		} catch {
			throw new ProviderError(
				provider,
				'transport_error',
				'Provider request could not be completed'
			);
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			const { status } = response;
			if (status === 401 || status === 403) {
				throw new ProviderError(provider, 'authentication', 'Provider denied the request', status);
			}
			if (status === 429) {
				throw new ProviderError(
					provider,
					'rate_limited',
					'Provider request rate limit reached',
					status,
					response.headers.get('retry-after') ?? undefined
				);
			}
			throw new ProviderError(
				provider,
				'http_error',
				'Provider returned an error',
				status,
				response.headers.get('retry-after') ?? undefined
			);
		}
		try {
			return options.responseType === 'text'
				? await boundedText(response)
				: await boundedJson(response);
		} catch {
			throw new ProviderError(
				provider,
				'invalid_response',
				'Provider did not return valid bounded data'
			);
		}
	};
}
