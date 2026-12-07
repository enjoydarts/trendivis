import { json, type RequestEvent } from '@sveltejs/kit';
import { apiError } from '../api.ts';
import type { PasskeySession } from '../passkeys.ts';
import type { AnalysisBucket } from './artifacts.ts';
import { PrivateAnalysisInputError } from './private-input.ts';
import { PrivateAnalysisWorkspace } from './private-workspace.ts';
import { WatchlistAnalysisWorkspace } from './watchlist-workspace.ts';
import { AnalysisRequestError, dateField, readBody, textField } from './workspace.ts';

const maximumResultSize = 12_000_000;

type PrivateAnalysisEvent = Pick<RequestEvent, 'request' | 'params' | 'url'> & {
	locals: {
		authOrigin: URL | null;
		passkeySession: PasskeySession | null;
		privateAnalysisWorker: boolean;
	};
	platform?: { env: { DB?: D1Database; HISTORY?: AnalysisBucket } };
};

function bindings({ platform }: PrivateAnalysisEvent) {
	const env = platform?.env;
	if (!env?.DB || !env.HISTORY) {
		throw new AnalysisRequestError(
			503,
			'private_analysis_storage_unavailable',
			'Analysis storage is unavailable'
		);
	}
	return { db: env.DB, bucket: env.HISTORY };
}

function workspace(event: PrivateAnalysisEvent) {
	const { db, bucket } = bindings(event);
	return new PrivateAnalysisWorkspace(db, bucket);
}

async function workspaceForWorker(event: PrivateAnalysisEvent, runKey: string) {
	const { db, bucket } = bindings(event);
	const watchlist = new WatchlistAnalysisWorkspace(db, bucket);
	return (await watchlist.batch.getRun(runKey))
		? watchlist
		: new PrivateAnalysisWorkspace(db, bucket);
}

async function respond(run: () => Promise<Response>) {
	try {
		return await run();
	} catch (error) {
		if (error instanceof PrivateAnalysisInputError && error.preparation) {
			return json(
				{
					error: { code: error.code, message: error.message, requestId: crypto.randomUUID() },
					preparation: error.preparation
				},
				{ status: error.status }
			);
		}
		if (error instanceof AnalysisRequestError || error instanceof PrivateAnalysisInputError)
			return apiError(error.status, error.code, error.message);
		console.error('Private analysis request failed');
		return apiError(503, 'private_analysis_storage_unavailable', 'Analysis storage is unavailable');
	}
}

function assertOwner(event: PrivateAnalysisEvent) {
	const origin = event.locals.authOrigin?.origin;
	if (!origin || !event.locals.passkeySession) {
		throw new AnalysisRequestError(401, 'authentication_required', 'Passkey sign-in required');
	}
	if (
		event.url.origin !== origin ||
		(event.request.method === 'POST' && event.request.headers.get('origin') !== origin)
	) {
		throw new AnalysisRequestError(403, 'invalid_origin', 'Request origin does not match');
	}
}

function runKeyOf(value: string | undefined) {
	if (!value || !/^[a-f0-9]{64}$/.test(value)) {
		throw new AnalysisRequestError(404, 'private_analysis_run_not_found', 'Analysis run not found');
	}
	return value;
}

export function privateAnalysisRuns(event: PrivateAnalysisEvent) {
	return respond(async () => {
		assertOwner(event);
		const service = workspace(event);
		if (event.request.method !== 'POST') return json(await service.batch.listRuns());
		const body = await readBody(event.request);
		const instrumentId = textField(body.instrumentId, 'instrument ID', 80);
		const session = dateField(body.session);
		const benchmarkId =
			body.benchmarkId === undefined ? undefined : textField(body.benchmarkId, 'benchmark ID', 80);
		return json(
			await service.enqueue(instrumentId, session, new Date().toISOString(), benchmarkId),
			{
				status: 202
			}
		);
	});
}

export function privateAnalysisRun(event: PrivateAnalysisEvent) {
	return respond(async () => {
		assertOwner(event);
		const runKey = runKeyOf(event.params.run);
		const { batch } = workspace(event);
		const run = await batch.getRun(runKey);
		if (!run) return apiError(404, 'private_analysis_run_not_found', 'Analysis run not found');
		if (event.request.method === 'POST') {
			const retry = await batch.retry(runKey);
			return retry
				? json(retry, { status: 202 })
				: apiError(409, 'not_retryable', 'Analysis run cannot be retried');
		}
		const publication = run.status === 'complete' ? await batch.getResult(runKey) : null;
		return json({ run, result: publication?.result ?? null });
	});
}

export function privateWatchlistRankings(event: PrivateAnalysisEvent) {
	return respond(async () => {
		assertOwner(event);
		const query = event.url.searchParams;
		const requestedDate = query.get('date');
		const session = requestedDate === null ? undefined : dateField(requestedDate);
		const direction = query.get('direction') ?? 'all';
		if (
			direction !== 'all' &&
			direction !== 'bull' &&
			direction !== 'bear' &&
			direction !== 'conflict'
		)
			throw new AnalysisRequestError(400, 'invalid_direction', 'Invalid analysis direction');
		const limit = Number(query.get('limit') ?? 50);
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
			throw new AnalysisRequestError(400, 'invalid_limit', 'Use a limit from 1 to 100');
		let runKey: string | undefined;
		let after = 0;
		const cursor = query.get('cursor');
		if (cursor !== null) {
			try {
				const [run, filter, rank, extra] = atob(cursor).split('|');
				if (
					extra !== undefined ||
					!/^[a-f0-9]{64}$/.test(run) ||
					filter !== direction ||
					!/^[1-9]\d{0,3}$/.test(rank ?? '') ||
					Number(rank) > 4000
				)
					throw new Error();
				runKey = run;
				after = Number(rank);
			} catch {
				throw new AnalysisRequestError(
					400,
					'invalid_cursor',
					'Cursor belongs to a different ranking'
				);
			}
		}
		const { db, bucket } = bindings(event);
		const { items, nextRank, meta } = await new WatchlistAnalysisWorkspace(db, bucket).rankingPage({
			session,
			runKey,
			after,
			limit,
			direction: direction === 'all' ? null : direction
		});
		return json({
			items,
			meta,
			cursor: meta && nextRank !== null ? btoa(`${meta.runKey}|${direction}|${nextRank}`) : null
		});
	});
}

function invalidLease(): never {
	throw new AnalysisRequestError(409, 'invalid_lease', 'Analysis lease is no longer active');
}

function assertWorker(event: PrivateAnalysisEvent) {
	if (!event.locals.privateAnalysisWorker) {
		throw new AnalysisRequestError(
			401,
			'analysis_worker_authentication_required',
			'Analysis worker authentication required'
		);
	}
}

export function privateAnalysisWorkerClaimNext(event: PrivateAnalysisEvent) {
	return respond(async () => {
		assertWorker(event);
		const body = await readBody(event.request);
		if (Object.keys(body).length > 0)
			return apiError(400, 'invalid_request', 'Expected an empty JSON object');
		const { db, bucket } = bindings(event);
		const lease = await new WatchlistAnalysisWorkspace(db, bucket).batch.claimNext();
		return lease ? json(lease) : new Response(null, { status: 204 });
	});
}

export function privateAnalysisWorker(event: PrivateAnalysisEvent) {
	return respond(async () => {
		assertWorker(event);
		const runKey = runKeyOf(event.params.run);
		const { action } = event.params;
		const body = await readBody(
			event.request,
			action === 'finish' || action === 'part' ? maximumResultSize : undefined
		);
		if (action === 'claim') {
			if (Object.keys(body).length > 0)
				return apiError(400, 'invalid_request', 'Expected an empty JSON object');
			const service = await workspaceForWorker(event, runKey);
			const lease = await service.batch.claim(runKey);
			return lease
				? json(lease)
				: apiError(409, 'not_claimable', 'Analysis run is not ready to claim');
		}
		const { leaseToken } = body;
		if (typeof leaseToken !== 'string' || !leaseToken || leaseToken.length > 128) invalidLease();
		const service = await workspaceForWorker(event, runKey);
		switch (action) {
			case 'input':
				return json(await service.inputForLease(runKey, leaseToken));
			case 'heartbeat': {
				const leaseExpiresAt = await service.batch.heartbeat(runKey, leaseToken);
				if (!leaseExpiresAt) invalidLease();
				return json({ leaseExpiresAt });
			}
			case 'part':
				return service instanceof WatchlistAnalysisWorkspace
					? json(await service.submitPart(runKey, leaseToken, body))
					: apiError(404, 'private_analysis_route_not_found', 'Analysis route not found');
			case 'finish': {
				const result = await service.complete(runKey, leaseToken, body);
				return json(result, { status: 'state' in result ? 202 : 200 });
			}
			case 'fail': {
				const failed = await service.batch.fail(runKey, leaseToken, 'worker_failed');
				if (!failed) invalidLease();
				return json(failed);
			}
			default:
				return apiError(404, 'private_analysis_route_not_found', 'Analysis route not found');
		}
	});
}
