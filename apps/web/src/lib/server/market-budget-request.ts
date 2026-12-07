import type { marketPreviewRequest } from '@trendivis/providers';
import { apiError } from './api.ts';
import type { MarketBudget } from './market-budget.ts';

export type MarketRequestBudget = Pick<MarketBudget, 'reserve' | 'settle'> &
	Partial<Pick<MarketBudget, 'takeRequestSlot'>>;

function unavailable() {
	return apiError(503, 'market_budget_unavailable', 'Provider call budget storage is unavailable');
}

function exhausted() {
	return apiError(
		429,
		'market_budget_exhausted',
		'The provider call budget is unavailable for this request'
	);
}

export async function runBudgetedMarketRequest<T>(
	budget: MarketRequestBudget | null,
	request: Pick<ReturnType<typeof marketPreviewRequest>, 'provider' | 'maxCalls'>,
	fetchImpl: typeof fetch,
	run: (meteredFetch: typeof fetch) => Promise<T>,
	now: () => Date = () => new Date()
): Promise<T | Response> {
	if (!budget) return unavailable();
	let reservation;
	try {
		reservation = await budget.reserve(request.provider, request.maxCalls, now());
	} catch {
		return unavailable();
	}
	if (!reservation) return exhausted();

	let calls = 0;
	let blocked = false;
	let pacingBlocked = false;
	let pacingUnavailable = false;
	const meteredFetch: typeof fetch = async (input, init) => {
		if (calls >= reservation.cap || now().toISOString().slice(0, 10) !== reservation.day) {
			blocked = true;
			throw new Error('The provider call has no active reservation');
		}
		// Reserve locally before awaiting the shared gate so parallel calls cannot exceed the request cap.
		calls++;
		let slot = true;
		try {
			slot = (await budget.takeRequestSlot?.(request.provider, now())) ?? true;
		} catch {
			pacingUnavailable = true;
		}
		if (!slot || pacingUnavailable || now().toISOString().slice(0, 10) !== reservation.day) {
			calls--;
			pacingBlocked ||= !slot;
			blocked ||= !pacingUnavailable && slot;
			throw new Error('No provider request slot is available');
		}
		return fetchImpl(input, init);
	};
	let result: { data: T } | { error: unknown };
	let settlementFailed = false;
	try {
		result = { data: await run(meteredFetch) };
	} catch (error) {
		result = { error };
	} finally {
		try {
			await budget.settle(reservation, calls);
		} catch {
			// The persisted reservation continues to charge its cap if settlement fails.
			settlementFailed = true;
		}
	}
	if (settlementFailed || pacingUnavailable) return unavailable();
	if (pacingBlocked) {
		const response = exhausted();
		response.headers.set('retry-after', '60');
		return response;
	}
	if (blocked) return exhausted();
	if ('error' in result) throw result.error;
	return result.data;
}
