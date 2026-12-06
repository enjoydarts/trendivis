import type { FeatureSnapshot } from '../../contracts/src/index.ts';
import type { V03Candidate, V03Eligibility, V03Ranks } from './analysis-v03.ts';
import { finiteV03, readV03Feature, V03_STRATEGIES } from './v03-score.ts';

const FEATURES = [
	'sma_5',
	'sma_20',
	'sma_25',
	'sma_50',
	'sma_75',
	'sma_200',
	'ema_12',
	'ema_26',
	'ema_50',
	'rsi_14',
	'macd_line',
	'macd_signal',
	'macd_hist',
	'adx_14',
	'di_plus_14',
	'di_minus_14',
	'supertrend',
	'stoch_k',
	'stoch_d',
	'bb_upper',
	'bb_mid',
	'bb_lower',
	'bb_width',
	'atr_14',
	'atr_pct',
	'obv',
	'mfi_14',
	'rvol_20',
	'donchian_high_20',
	'donchian_low_20',
	'donchian_high_55',
	'donchian_low_55',
	'high_252',
	'low_252',
	'roc_5',
	'roc_20',
	'roc_60',
	'return_20_pct',
	'return_60_pct',
	'relative_strength_20',
	'relative_strength_60',
	'max_drawdown_60',
	'max_drawdown_252'
] as const;

const SCORE_FIELDS = [
	'score',
	'rank',
	'median_turnover',
	'relative_strength_percentile',
	'momentum_percentile'
] as const;

const OPERATORS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'] as const;
type NumericField = (typeof FEATURES)[number] | (typeof SCORE_FIELDS)[number];
type NumericOperator = (typeof OPERATORS)[number];

const ENUMS = {
	market: ['JP', 'US'],
	direction: ['bull', 'bear', 'conflict'],
	grade: ['S', 'A', 'B', 'C', 'D'],
	eligibility: ['eligible', 'excluded'],
	price_basis: ['raw', 'split_adjusted'],
	strategy_id: V03_STRATEGIES
} as const;

type EnumField = keyof typeof ENUMS;
type EnumPredicate = {
	[Field in EnumField]: { field: Field; op: 'eq' | 'ne'; value: (typeof ENUMS)[Field][number] };
}[EnumField];
type NumericPredicate = { field: NumericField; op: NumericOperator; value: number };
type Predicate = EnumPredicate | NumericPredicate;
export type V03ScreenCondition = Predicate | { op: 'and' | 'or'; conditions: V03ScreenCondition[] };

export interface V03ScreenQuery {
	version: 'v1';
	where: V03ScreenCondition;
}

export interface V03ScreenRow {
	snapshot: FeatureSnapshot | null;
	candidate?: V03Candidate | null;
	eligibility?: V03Eligibility;
	ranks?: V03Ranks;
	rank?: number | null;
}

export class V03ScreenValidationError extends Error {
	override name = 'V03ScreenValidationError';
}

function includes<const T extends string>(list: readonly T[], value: unknown): value is T {
	return typeof value === 'string' && (list as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === 'object' &&
		value !== null &&
		(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
	);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]) {
	return (
		Object.keys(value).length === expected.length &&
		expected.every((key) => Object.hasOwn(value, key))
	);
}

const numericFields = [...FEATURES, ...SCORE_FIELDS];

function numericValue(field: NumericField, value: unknown) {
	if (!finiteV03(value)) return false;
	switch (field) {
		case 'score':
			return value >= 0 && value <= 100;
		case 'rank':
			return Number.isSafeInteger(value) && value >= 1;
		case 'median_turnover':
			return value >= 0;
		case 'relative_strength_percentile':
		case 'momentum_percentile':
			return value >= 0 && value <= 1;
		default:
			return true;
	}
}

export function parseV03ScreenQuery(value: unknown): V03ScreenQuery {
	if (!isRecord(value) || !exactKeys(value, ['version', 'where']) || value.version !== 'v1') {
		throw new V03ScreenValidationError('Expected a screener query with version v1 and where');
	}
	let predicates = 0;

	function parse(condition: unknown, depth: number): V03ScreenCondition {
		if (depth > 3)
			throw new V03ScreenValidationError('Screener conditions may be at most 3 levels deep');
		if (!isRecord(condition))
			throw new V03ScreenValidationError('Expected a screener condition object');
		if (condition.op === 'and' || condition.op === 'or') {
			if (
				!exactKeys(condition, ['op', 'conditions']) ||
				!Array.isArray(condition.conditions) ||
				condition.conditions.length === 0 ||
				condition.conditions.length > 20
			) {
				throw new V03ScreenValidationError('Screener groups require 1 to 20 conditions');
			}
			return {
				op: condition.op,
				conditions: Array.from(condition.conditions, (child) => parse(child, depth + 1))
			};
		}

		if (++predicates > 20)
			throw new V03ScreenValidationError('Screener queries may have at most 20 predicates');
		if (!exactKeys(condition, ['field', 'op', 'value'])) {
			throw new V03ScreenValidationError('Screener predicates require field, op and value');
		}
		const { field, op } = condition;
		const operand = condition.value;
		if (includes(numericFields, field)) {
			if (!includes(OPERATORS, op))
				throw new V03ScreenValidationError('Invalid numeric screener operator');
			if (!numericValue(field, operand))
				throw new V03ScreenValidationError('Invalid numeric screener value');
			return { field, op, value: operand as number };
		}
		if (typeof field !== 'string' || !Object.hasOwn(ENUMS, field)) {
			throw new V03ScreenValidationError('Unknown screener field');
		}
		const enumField = field as EnumField;
		if (op !== 'eq' && op !== 'ne')
			throw new V03ScreenValidationError('Invalid enum screener operator');
		if (!includes(ENUMS[enumField], operand))
			throw new V03ScreenValidationError('Invalid enum screener value');
		return { field: enumField, op, value: operand } as EnumPredicate;
	}

	return { version: 'v1', where: parse(value.where, 1) };
}

function numberFromRow(field: NumericField, row: V03ScreenRow) {
	switch (field) {
		case 'score':
			return row.candidate?.score ?? null;
		case 'rank':
			return row.rank ?? null;
		case 'median_turnover':
			return row.eligibility?.median_turnover ?? null;
		case 'relative_strength_percentile':
		case 'momentum_percentile':
			return row.ranks?.[field] ?? null;
		default:
			return readV03Feature(row.snapshot, field);
	}
}

function enumFromRow(field: EnumField, row: V03ScreenRow) {
	switch (field) {
		case 'market':
			return row.snapshot?.market ?? row.candidate?.market ?? null;
		case 'price_basis':
			return row.snapshot?.price_basis ?? null;
		case 'direction':
			return row.candidate?.direction ?? null;
		case 'grade':
			return row.candidate?.grade ?? null;
		case 'eligibility':
			return row.eligibility?.status ?? null;
		case 'strategy_id':
			return row.candidate?.strategy_ids ?? null;
	}
}

function matchesPredicate(predicate: Predicate, row: V03ScreenRow) {
	if (typeof predicate.value === 'number') {
		const value = numberFromRow(predicate.field, row);
		if (!finiteV03(value)) return false;
		switch (predicate.op) {
			case 'eq':
				return value === predicate.value;
			case 'ne':
				return value !== predicate.value;
			case 'gt':
				return value > predicate.value;
			case 'gte':
				return value >= predicate.value;
			case 'lt':
				return value < predicate.value;
			case 'lte':
				return value <= predicate.value;
		}
	}
	const value = enumFromRow(predicate.field, row);
	if (value === null) return false;
	const matches = Array.isArray(value)
		? value.some((entry) => entry === predicate.value)
		: value === predicate.value;
	return predicate.op === 'eq' ? matches : !matches;
}

export function matchesV03Screen(query: V03ScreenQuery, row: V03ScreenRow): boolean {
	function matches(condition: V03ScreenCondition): boolean {
		if ('conditions' in condition) {
			return condition.op === 'and'
				? condition.conditions.every(matches)
				: condition.conditions.some(matches);
		}
		return matchesPredicate(condition, row);
	}

	return matches(query.where);
}
