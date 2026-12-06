import type { Market, PriceBasis } from './index.ts';

export interface NormalizedBar {
	instrument_id: string;
	market: Market;
	/** Market-local trading date. */
	session: string;
	provider: string;
	revision: string;
	/** UTC timestamp when this revision may first be used. */
	available_at: string;
	/** UTC timestamp when this revision was ingested, when known. */
	ingested_at?: string;
	currency: string;
	adjustment_policy: PriceBasis;
	open: number | null;
	high: number | null;
	low: number | null;
	close: number | null;
	volume: number | null;
	open_raw?: number | null;
	high_raw?: number | null;
	low_raw?: number | null;
	close_raw?: number | null;
	volume_raw?: number | null;
	quality_flags: string[];
}

export interface FeatureSnapshot {
	instrument_id: string;
	market: Market;
	session: string;
	available_at: string;
	feature_version: string;
	input_revision: string;
	price_basis: PriceBasis;
	features: Record<string, number | null>;
	validity: Record<string, boolean>;
	/** A reason for each feature whose value is null. */
	unavailable_reasons: Record<string, string>;
	quality_flags: string[];
}

export interface SignalEvent {
	event_id: string;
	instrument_id: string;
	strategy_id: string;
	strategy_version: string;
	engine_version: string;
	data_revision: string;
	event_date: string;
	observed_date: string;
	/** UTC timestamp of first observation, when known. */
	observed_at?: string;
	direction: 'bull' | 'bear';
	score: number | null;
	quality_flags: string[];
	evidence_ids: string[];
}
