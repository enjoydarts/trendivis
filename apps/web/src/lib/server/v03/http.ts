import { json, type RequestEvent } from '@sveltejs/kit';
import { V03ScreenValidationError, parseV03ScreenQuery } from '@trendivis/core';
import { apiError } from '../api.ts';
import { FixtureBacktestStore, parseFixtureHoldout } from './backtest.ts';
import { FixtureInputError, normaliseFixtureHistory } from './fixture.ts';
import { ResearchError } from './research.ts';
import { FixtureRetentionError, FixtureRetentionStore, isFixtureRunPurged } from './retention.ts';
import { FixtureScreenStore, selectV03ScreenInstruments } from './screening.ts';
import {
	AnalysisRequestError,
	AnalysisWorkspace,
	dateField,
	marketOf,
	readBody,
	textField
} from './workspace.ts';

export function workspaceFor(platform: App.Platform | undefined) {
	if (!platform?.env.DB || !platform.env.HISTORY) {
		throw new AnalysisRequestError(
			503,
			'analysis_storage_unavailable',
			'Local analysis bindings are unavailable'
		);
	}
	return new AnalysisWorkspace(platform.env.DB, platform.env.HISTORY);
}

function notFound() {
	return apiError(404, 'analysis_route_not_found', 'Analysis route not found');
}

function listingUrl(url: URL) {
	const market = marketOf(url.searchParams.get('market') ?? 'JP');
	const rawDate = url.searchParams.get('date');
	const session = rawDate ? dateField(rawDate) : undefined;
	const direction = url.searchParams.get('direction') ?? undefined;
	if (direction && !['bull', 'bear', 'conflict'].includes(direction)) {
		throw new AnalysisRequestError(400, 'invalid_direction', 'Invalid analysis direction');
	}
	return { market, session, direction };
}

function pageRequest(url: URL, direction: string | undefined) {
	const limit = Number(url.searchParams.get('limit') ?? 50);
	if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
		throw new AnalysisRequestError(400, 'invalid_limit', 'Use a limit from 1 to 100');
	}
	const token = url.searchParams.get('cursor');
	if (!token) return { limit, offset: 0, runKey: null };
	try {
		const [runKey, filter, index, extra] = atob(token).split('|');
		if (
			extra !== undefined ||
			!/^[a-f0-9]{64}$/.test(runKey) ||
			filter !== (direction ?? '') ||
			!/^[1-9]\d{0,6}$/.test(index ?? '')
		)
			throw new Error();
		return { limit, offset: Number(index), runKey };
	} catch {
		throw new AnalysisRequestError(400, 'invalid_cursor', 'Cursor belongs to a different ranking');
	}
}

async function get(
	event: RequestEvent,
	service: AnalysisWorkspace,
	parts: string[]
): Promise<Response> {
	const [category, key, suffix, extra] = parts;
	const { url } = event;
	if (category === 'rankings' && !key) {
		const { market, session, direction } = listingUrl(url);
		const { runKey, offset, limit } = pageRequest(url, direction);
		const selected = runKey ? await service.batch.getResult(runKey) : null;
		if (
			runKey &&
			(!selected ||
				selected.run.status !== 'complete' ||
				selected.run.market !== market ||
				(session && selected.run.sessionDate !== session))
		) {
			throw new AnalysisRequestError(
				400,
				'invalid_cursor',
				'Cursor belongs to a different snapshot'
			);
		}
		const published = selected ?? (await service.batch.getPublished(market, session));
		if (!published) return json({ items: [], cursor: null, meta: null });
		const rows = published.result.analysis.rankings.filter(
			(row) => !direction || row.direction === direction
		);
		const next = offset + limit;
		const cursor =
			next < rows.length ? btoa(`${published.run.runKey}|${direction ?? ''}|${next}`) : null;
		return json({ items: rows.slice(offset, next), cursor, meta: published.run });
	}
	if (category === 'runs' && !key) {
		return json(
			await service.batch.listRuns(
				url.searchParams.has('market') ? listingUrl(url).market : undefined
			)
		);
	}
	if (category === 'runs' && key && !suffix) return json(await service.requireRun(key));
	if (category === 'runs' && key && suffix === 'input' && !extra) {
		const run = await service.requireRun(key);
		if (run.status !== 'active')
			throw new AnalysisRequestError(409, 'no_active_job', 'Claim the local job first');
		const fixture = await service.input(run);
		return json({
			as_of: fixture.asOf,
			calendar: fixture.calendar.map(({ date, closesAt }) => ({ date, closes_at: closesAt })),
			benchmark_bars: normaliseFixtureHistory(fixture.benchmark),
			instruments: fixture.histories.map((history) => ({
				id: history.instrument.id,
				bars: normaliseFixtureHistory(history)
			}))
		});
	}
	if (category === 'instruments' && key && !extra) {
		const { market, session } = listingUrl(url);
		const published = await service.batch.getPublished(market, session);
		const instrument = published?.result.instruments.find(({ id }) => id === key);
		const analysis = published?.result.analysis.instruments.find(
			({ instrument_id }) => instrument_id === key
		);
		if (!published || !instrument || !analysis) return notFound();
		if (!suffix)
			return json({
				instrument,
				analysis,
				meta: published.run,
				events: published.result.analysis.events.filter(
					({ instrument_id }) => instrument_id === key
				),
				research: await service.research.get(published.run.runKey, key)
			});
		if (suffix === 'history') {
			const from = dateField(url.searchParams.get('from'));
			const to = dateField(url.searchParams.get('to'));
			if (from > to || Date.parse(to) - Date.parse(from) > 366 * 86_400_000) {
				throw new AnalysisRequestError(400, 'invalid_range', 'Use a date range of up to 366 days');
			}
			const { fixture, features } = await service.history(published.run.runKey);
			const inside = (day: string) => day >= from && day <= to && day <= fixture.session;
			return json({
				instrument,
				meta: published.run,
				bars:
					fixture.histories
						.find((row) => row.instrument.id === key)
						?.bars.filter(({ session: day }) => inside(day)) ?? [],
				snapshots: features[key]?.filter(({ session: day }) => inside(day)) ?? []
			});
		}
	}
	if (category === 'research' && key && suffix && !extra)
		return json(await service.research.get(key, suffix));
	if (category === 'notifications' && key && !suffix)
		return json({ items: await service.notifications(key), mode: 'fixture_preview' });
	if (category === 'retention' && key && !suffix) {
		const preview = await new FixtureRetentionStore(service.db, service.bucket).preview(key);
		return preview ? json(preview) : notFound();
	}
	if (category === 'backtests' && !key && url.searchParams.has('runKey')) {
		const runKey = textField(url.searchParams.get('runKey'), 'run key', 64);
		const before = url.searchParams.get('before') ?? undefined;
		return json(await new FixtureBacktestStore(service).listHoldouts(runKey, before));
	}
	if (category === 'backtests' && key && !suffix) {
		const result = await new FixtureBacktestStore(service).get(key);
		return result ? json(result) : notFound();
	}
	if (category === 'screens' && !key)
		return json(await new FixtureScreenStore(service.db).list(listingUrl(url).market));
	return notFound();
}

async function post(
	event: RequestEvent,
	service: AnalysisWorkspace,
	parts: string[]
): Promise<Response> {
	const [category, key, suffix, extra] = parts;
	if (category === 'runs' && !key) {
		const body = await readBody(event.request);
		return json(
			await service.enqueue(
				marketOf(body.market),
				body.session ? dateField(body.session) : undefined
			),
			{ status: 202 }
		);
	}
	if (category === 'runs' && key && suffix && !extra) {
		const body = await readBody(event.request, suffix === 'finish' ? 12_000_000 : 8192);
		switch (suffix) {
			case 'claim': {
				const lease = await service.batch.claim(key);
				if (!lease)
					throw new AnalysisRequestError(409, 'not_claimable', 'Run is not ready to claim');
				return json(lease);
			}
			case 'finish':
				return json(await service.complete(key, textField(body.leaseToken, 'lease token'), body));
			case 'fail':
				return json(
					await service.batch.fail(key, textField(body.leaseToken, 'lease token'), 'worker_failed')
				);
			case 'retry': {
				const retry = await service.batch.retry(key);
				if (!retry) throw new AnalysisRequestError(409, 'not_retryable', 'Run cannot be retried');
				return json(retry, { status: 202 });
			}
			case 'heartbeat':
				return json({
					leaseExpiresAt: await service.batch.heartbeat(
						key,
						textField(body.leaseToken, 'lease token')
					)
				});
		}
	}
	if (category === 'screen' && !key) {
		const body = await readBody(event.request);
		const market = marketOf(body.market);
		const query = parseV03ScreenQuery(body.query);
		const published = await service.batch.getPublished(
			market,
			body.session ? dateField(body.session) : undefined
		);
		return json({
			items: published ? selectV03ScreenInstruments(published.result.analysis, query) : [],
			meta: published?.run ?? null
		});
	}
	if (category === 'screens' && !key) {
		const body = await readBody(event.request);
		return json(
			await new FixtureScreenStore(service.db).save(marketOf(body.market), body.name, body.query),
			{ status: 201 }
		);
	}
	if (category === 'backtests' && !key) {
		const body = await readBody(event.request);
		if (body.historicalUniverse !== undefined && typeof body.historicalUniverse !== 'boolean') {
			throw new AnalysisRequestError(
				400,
				'invalid_backtest_mode',
				'Use a boolean historicalUniverse'
			);
		}
		return json(
			await new FixtureBacktestStore(service).run(textField(body.runKey, 'run key'), {
				endSession: body.endSession ? dateField(body.endSession) : undefined,
				costBps: body.costBps as number | undefined,
				slippageBps: body.slippageBps as number | undefined,
				historicalUniverse: body.historicalUniverse === true,
				holdout: body.holdout === undefined ? undefined : parseFixtureHoldout(body.holdout)
			}),
			{ status: 201 }
		);
	}
	if (category === 'retention' && key && !suffix) {
		const body = await readBody(event.request);
		return json(
			await new FixtureRetentionStore(service.db, service.bucket).purge(
				key,
				textField(body.confirmation, 'confirmation')
			)
		);
	}
	if (category === 'research' && key && suffix && !extra) {
		return json(await service.review(key, suffix), { status: 201 });
	}
	return notFound();
}

export function analysisApi(method: 'GET' | 'POST') {
	return async (event: RequestEvent): Promise<Response> => {
		try {
			const workspace = workspaceFor(event.platform);
			const parts = (event.params.path ?? '').split('/');
			return method === 'GET'
				? await get(event, workspace, parts)
				: await post(event, workspace, parts);
		} catch (error) {
			if (
				error instanceof AnalysisRequestError ||
				error instanceof ResearchError ||
				error instanceof FixtureRetentionError
			)
				return apiError(error.status, error.code, error.message);
			if (isFixtureRunPurged(error))
				return apiError(410, 'fixture_run_purged', 'This fixture run was deleted');
			if (error instanceof V03ScreenValidationError || error instanceof FixtureInputError)
				return apiError(422, 'invalid_analysis_input', error.message);
			console.error(JSON.stringify({ message: 'Analysis request failed', method }));
			return apiError(500, 'analysis_error', 'Fixture analysis failed');
		}
	};
}
