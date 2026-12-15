import type { ApprovedInsight } from './approved-insights.ts';
import { AnalysisValidationError, type AnalysisEvidence } from './result-validation.ts';

export function analysisSelectionSchema(candidates: readonly ApprovedInsight[]) {
	const id = { type: 'string', enum: candidates.map((candidate) => candidate.id) };
	const ids = { type: 'array', items: id };
	return {
		type: 'object',
		properties: { lead: id, focus: ids, contrast: ids, watch: ids },
		required: ['lead', 'focus', 'contrast', 'watch'],
		additionalProperties: false
	};
}

export function renderAnalysisSelection(
	value: unknown,
	candidates: readonly ApprovedInsight[],
	evidence: Record<string, AnalysisEvidence>
) {
	const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
	const malformed = (path: string): never => {
		throw new AnalysisValidationError('validation_schema', path, 'invalid candidate selection');
	};
	if (!value || typeof value !== 'object' || Array.isArray(value)) malformed('$');
	const selection = value as Record<string, unknown>;
	if (Object.keys(selection).length !== 4) malformed('$');
	function choice(id: unknown, path: string) {
		return (typeof id === 'string' && byId.get(id)) || malformed(path);
	}
	function choices(ids: unknown, path: string) {
		if (!Array.isArray(ids)) return malformed(path);
		return [...new Set(ids.map((id) => choice(id, path)))];
	}
	const lead = choice(selection.lead, '$.lead');
	const focus = choices(selection.focus, '$.focus')
		.filter((item) => item !== lead)
		.slice(0, 4);
	const contrast = choices(selection.contrast, '$.contrast');
	const watch = choices(selection.watch, '$.watch').slice(0, 2);
	const selected = [lead, ...focus];
	function state(section: ApprovedInsight['section']) {
		const item = [...selected, ...candidates].find(
			(candidate) => candidate.section === section && candidate.status
		);
		return item
			? {
					status: item.status,
					interpretation: item.fact + item.interpretation,
					evidence_keys: item.evidenceKeys
				}
			: {
					status: 'unknown',
					interpretation: 'この状態を判断できる指標が揃っていません。',
					evidence_keys: []
				};
	}
	const [first, second] = contrast;
	const differentDirections =
		contrast.length === 2 &&
		first?.direction &&
		second?.direction &&
		first.direction !== second.direction;
	return {
		headline: { text: lead.fact, evidence_keys: lead.evidenceKeys },
		summary: { text: lead.interpretation, evidence_keys: lead.evidenceKeys },
		trend: {
			short_term: state('short_term'),
			medium_term: state('medium_term'),
			long_term: state('long_term')
		},
		momentum: state('momentum'),
		trend_strength: state('trend_strength'),
		overheating: state('overheating'),
		volatility: state('volatility'),
		volume_activity: state('volume_activity'),
		relative_strength: state('relative_strength'),
		observations: selected.map((item) => ({
			indicator: item.indicator,
			fact: item.fact,
			interpretation: item.interpretation,
			evidence_keys: item.evidenceKeys,
			education_key: item.educationKey
		})),
		conflicting_signals: differentDirections
			? [
					{
						text: first.fact + second.fact,
						evidence_keys: [...new Set([...first.evidenceKeys, ...second.evidenceKeys])]
					}
				]
			: [],
		support_resistance: (['support', 'resistance'] as const).flatMap((kind) => {
			const match = Object.entries(evidence).find(
				([, entry]) =>
					entry.level_kind === kind && entry.value !== null && Number.isFinite(entry.value)
			);
			return match
				? [
						{
							kind,
							level_key: match[0],
							interpretation: '過去の値動きをもとにした参考水準です。',
							evidence_keys: [match[0]]
						}
					]
				: [];
		}),
		changes_since_previous: [],
		watchpoints: watch.map((item) => ({
			text: `次の取引日には、${item.indicator}の変化を確認できます。`,
			evidence_keys: item.evidenceKeys
		})),
		limitations: ['保存済みの日足指標を使っています。値動きの原因は指標からは分かりません。']
	};
}
