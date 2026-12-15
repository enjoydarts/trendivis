import schema from './analysis-result.schema.json' with { type: 'json' };
import { educationKeys } from '../../insights/learning-explanations.ts';

export type AnalysisEvidence = {
	value: number | null;
	chart_key?: string;
	level_kind?: 'support' | 'resistance';
};

type JsonSchema = {
	type?: string | string[];
	properties?: Record<string, JsonSchema>;
	required?: string[];
	additionalProperties?: boolean;
	items?: JsonSchema;
	enum?: unknown[];
};

const resultSchema = schema as JsonSchema;

type AnalysisValidationCode = 'validation_schema' | 'validation_evidence' | 'validation_text';

export class AnalysisValidationError extends Error {
	readonly code: AnalysisValidationCode;
	constructor(code: AnalysisValidationCode, path: string, message: string) {
		super(`Invalid analysis result at ${path}: ${message}`);
		this.name = 'AnalysisValidationError';
		this.code = code;
	}
}

function matchesType(value: unknown, type: string): boolean {
	switch (type) {
		case 'object':
			return value !== null && typeof value === 'object' && !Array.isArray(value);
		case 'array':
			return Array.isArray(value);
		case 'null':
			return value === null;
		case 'string':
			return typeof value === 'string';
		default:
			return false;
	}
}

/** Validate the app's original schema subset, then enforce evidence and safe-copy rules. */
function validateSchema(value: unknown, spec: JsonSchema, path: string): void {
	if (spec.type) {
		const types = Array.isArray(spec.type) ? spec.type : [spec.type];
		if (!types.some((type) => matchesType(value, type)))
			throw new AnalysisValidationError(
				'validation_schema',
				path,
				`expected ${types.join(' or ')}`
			);
	}
	if (spec.enum && !spec.enum.includes(value))
		throw new AnalysisValidationError(
			'validation_schema',
			path,
			'value is outside the allowed enum'
		);
	if (spec.properties) {
		if (value === null || typeof value !== 'object' || Array.isArray(value))
			throw new AnalysisValidationError('validation_schema', path, 'expected object');
		const object = value as Record<string, unknown>;
		for (const key of spec.required ?? []) {
			if (!Object.prototype.hasOwnProperty.call(object, key))
				throw new AnalysisValidationError(
					'validation_schema',
					`${path}.${key}`,
					'required property is missing'
				);
		}
		if (spec.additionalProperties === false) {
			for (const key of Object.keys(object)) {
				if (!Object.prototype.hasOwnProperty.call(spec.properties, key))
					throw new AnalysisValidationError(
						'validation_schema',
						`${path}.${key}`,
						'additional property is forbidden'
					);
			}
		}
		for (const [key, child] of Object.entries(spec.properties)) {
			if (Object.prototype.hasOwnProperty.call(object, key))
				validateSchema(object[key], child, `${path}.${key}`);
		}
	}
	if (spec.items) {
		if (!Array.isArray(value))
			throw new AnalysisValidationError('validation_schema', path, 'expected array');
		value.forEach((item, index) => validateSchema(item, spec.items!, `${path}[${index}]`));
	}
}

const FIXED_TECHNICAL_TERMS = new Set([
	'RSI14',
	'RSI9',
	'SMA5',
	'SMA20',
	'SMA25',
	'SMA50',
	'SMA75',
	'SMA100',
	'SMA200',
	'EMA5',
	'EMA9',
	'EMA12',
	'EMA20',
	'EMA25',
	'EMA26',
	'EMA50',
	'EMA75',
	'EMA100',
	'EMA200',
	'MACD',
	'MACD12',
	'MACD26',
	'MACD9',
	'ADX14',
	'ATR14',
	'BB20',
	'BB20,2',
	'MA5',
	'MA20',
	'MA50',
	'MA200'
]);

const HTML_OR_MARKDOWN =
	/<\/?[a-z][^>]*>|<!doctype|&(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);|```|\[[^\]]+\]\([^)]*\)/i;
const NUMBER = /[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s?%|円|ドル|USD|JPY|株|倍|bp|bps)?/iu;
const MOVING_AVERAGE_WINDOW = /(?<![\d.,+-])(?:5|9|12|20|25|26|50|75|100|200)日(?:移動平均線|線)/gu;
const UNSAFE_RECOMMENDATION =
	/買(?:い|う|え|った|わな)|売(?:り|る|れ|った|らな)|購入|売却|保有すべき|投資すべき|(?:目標|想定)株価|売買(?:推奨|判断)|(?:buy|sell|purchase|hold)\s+(?:now|shares|the stock)|\b(?:price target|will (?:rise|fall|go up|go down)|guaranteed return)\b/i;

function textFields(value: unknown, path = '$'): Array<{ value: string; path: string }> {
	if (typeof value === 'string') return [{ value, path }];
	if (Array.isArray(value))
		return value.flatMap((item, index) => textFields(item, `${path}[${index}]`));
	if (value && typeof value === 'object') {
		return Object.entries(value).flatMap(([key, item]) =>
			key === 'evidence_keys' || key === 'level_key' || key === 'education_key'
				? []
				: textFields(item, `${path}.${key}`)
		);
	}
	return [];
}

function validateSafeText(value: unknown): void {
	for (const { value: text, path } of textFields(value)) {
		if (HTML_OR_MARKDOWN.test(text))
			throw new AnalysisValidationError('validation_text', path, 'markup is forbidden');
		if (UNSAFE_RECOMMENDATION.test(text))
			throw new AnalysisValidationError(
				'validation_text',
				path,
				'investment recommendations and price predictions are forbidden'
			);
		const withoutTerms = text
			.normalize('NFKC')
			.replace(MOVING_AVERAGE_WINDOW, ' ')
			.replace(/\b[A-Z]{2,}(?:\d+(?:,\d+)?)?\b/gi, (term) =>
				FIXED_TECHNICAL_TERMS.has(term.toUpperCase()) ? ' ' : term
			);
		if (NUMBER.test(withoutTerms))
			throw new AnalysisValidationError(
				'validation_text',
				path,
				'financial numbers must be rendered from evidence, not generated in prose'
			);
	}
}

function validateEvidence(value: unknown, evidence: Record<string, AnalysisEvidence>): void {
	const walk = (current: unknown, path = '$'): void => {
		if (Array.isArray(current)) {
			current.forEach((item, index) => walk(item, `${path}[${index}]`));
			return;
		}
		if (!current || typeof current !== 'object') return;
		const object = current as Record<string, unknown>;
		if (Array.isArray(object.evidence_keys)) {
			const signedValues: number[] = [];
			const allowsEmpty = object.status === 'unknown' || object.status === 'not_applicable';
			if (object.evidence_keys.length === 0 && !allowsEmpty)
				throw new AnalysisValidationError(
					'validation_evidence',
					`${path}.evidence_keys`,
					'at least one evidence key is required'
				);
			for (const key of object.evidence_keys) {
				if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(evidence, key))
					throw new AnalysisValidationError(
						'validation_evidence',
						`${path}.evidence_keys`,
						`unknown evidence key ${String(key)}`
					);
				if (evidence[key].value === null || !Number.isFinite(evidence[key].value))
					throw new AnalysisValidationError(
						'validation_evidence',
						`${path}.evidence_keys`,
						`evidence ${key} has no finite value`
					);
				if (
					/^(?:subject_\d+_)?(?:return_20|roc5Pct|roc20Pct|sma20DeviationPct|sma50DeviationPct|sma200DeviationPct)$/.test(
						key
					)
				)
					signedValues.push(evidence[key].value!);
			}
			if (
				path.startsWith('$.trend.') &&
				signedValues.length &&
				signedValues.length === object.evidence_keys.length &&
				((object.status === 'bullish' && signedValues.every((number) => number < 0)) ||
					(object.status === 'bearish' && signedValues.every((number) => number > 0)))
			)
				throw new AnalysisValidationError(
					'validation_evidence',
					`${path}.status`,
					'direction contradicts all cited signed trend evidence'
				);
		}
		if (typeof object.level_key === 'string') {
			const level = evidence[object.level_key];
			if (!level || level.value === null || !Number.isFinite(level.value))
				throw new AnalysisValidationError(
					'validation_evidence',
					`${path}.level_key`,
					'level key is not an available numeric evidence item'
				);
			if (level.level_kind !== object.kind)
				throw new AnalysisValidationError(
					'validation_evidence',
					`${path}.level_key`,
					'level key does not match the declared support/resistance kind'
				);
		}
		if (typeof object.education_key === 'string' && !educationKeys.has(object.education_key))
			throw new AnalysisValidationError(
				'validation_evidence',
				`${path}.education_key`,
				'unknown education key'
			);
		for (const [key, child] of Object.entries(object)) walk(child, `${path}.${key}`);
	};
	walk(value);
}

/** Throw on malformed, unsupported, ungrounded, or unsafe model output. */
export function validateAnalysisResult<T = unknown>(
	value: unknown,
	evidence: Record<string, AnalysisEvidence>
): T {
	validateSchema(value, resultSchema, '$');
	validateEvidence(value, evidence);
	validateSafeText(value);
	return value as T;
}
