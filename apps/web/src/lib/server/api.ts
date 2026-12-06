import { json, type RequestEvent } from '@sveltejs/kit';
import { IdempotencyConflict, InvalidCursor } from './workbench.ts';

export function apiError(status: number, code: string, message: string): Response {
	return json({ error: { code, message, requestId: crypto.randomUUID() } }, { status });
}

export function isSameOrigin(request: Request, url: URL): boolean {
	const origin = request.headers.get('origin');
	return !origin || origin === url.origin;
}

export function respond(
	handler: (event: RequestEvent) => Response | Promise<Response>
): (event: RequestEvent) => Promise<Response> {
	return async (event) => {
		try {
			return await handler(event);
		} catch (error) {
			if (error instanceof InvalidCursor) return apiError(400, 'invalid_cursor', error.message);
			if (error instanceof IdempotencyConflict)
				return apiError(409, 'idempotency_conflict', error.message);
			console.error(
				JSON.stringify({ message: 'Fixture API request failed', method: event.request.method })
			);
			return apiError(500, 'storage_error', 'Fixture storage request failed');
		}
	};
}
