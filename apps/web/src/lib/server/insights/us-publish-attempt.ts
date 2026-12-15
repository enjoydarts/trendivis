const leaseMs = 10 * 60_000;

export async function claimUsPublication(db: D1Database, session: string, now: number) {
	const token = crypto.randomUUID();
	const row = await db
		.prepare(
			`INSERT INTO insights_us_api_attempts (session_date, status, lease_until, updated_at, claim_token)
			 VALUES (?1, 'running', ?2, ?3, ?4)
			 ON CONFLICT(session_date) DO UPDATE SET status = 'running', lease_until = excluded.lease_until,
			 updated_at = excluded.updated_at, claim_token = excluded.claim_token
			 WHERE insights_us_api_attempts.status != 'complete' AND insights_us_api_attempts.lease_until <= ?3
			 RETURNING claim_token`
		)
		.bind(session, now + leaseMs, now, token)
		.first<{ claim_token: string }>();
	return row?.claim_token ?? null;
}

export async function releaseUsPublication(
	db: D1Database,
	session: string,
	token: string,
	now: number,
	success: boolean,
	cooldown: number,
	attemptsDelta = 1
) {
	await db
		.prepare(
			`UPDATE insights_us_api_attempts
			 SET status = ?1, lease_until = ?2, updated_at = ?3, attempts = attempts + ?6
			 WHERE session_date = ?4 AND status = 'running' AND claim_token = ?5`
		)
		.bind(
			success ? 'complete' : 'error',
			success ? Number.MAX_SAFE_INTEGER : now + cooldown,
			now,
			session,
			token,
			attemptsDelta
		)
		.run();
}
