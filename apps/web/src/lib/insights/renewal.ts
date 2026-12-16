import type { InsightsFilters, InsightsMarket } from '@trendivis/contracts';

export interface RenewalChange {
	id: string;
	market: InsightsMarket;
	session: string;
	previousSession: string;
	snapshotId: string;
	instrumentId: string;
	name: string;
	symbol: string;
	rule: string;
	goalFilters?: InsightsFilters;
	title: string;
	question: string;
	previous: number;
	previousClose?: number | null;
	currentClose?: number | null;
	current: number;
	threshold: number;
	previousThreshold: number;
	unit: string;
	source: string;
	basis: 'split_adjusted';
	cutoff: string;
}

export interface RenewalMarket {
	market: InsightsMarket;
	session: string;
	previousSession: string | null;
	cutoff: string;
	snapshotId: string;
	scope: string;
	total: number;
	compared: number;
	up: number;
	flat: number;
	down: number;
	indexReturn: number | null;
	headline: string;
	commonCompared?: number;
	breadthDifference?: number | null;
	median?: number | null;
	industries?: {
		code: string;
		name: string;
		total: number;
		compared: number;
		median: number;
		difference: number;
	}[];
	state?: 'trading' | 'closed' | 'waiting' | 'delayed' | 'complete' | 'unknown';
	expectedSession?: string | null;
}

export interface RenewalReview {
	id: string;
	name: string;
	question: string;
	dueSession: string;
	answer: boolean | null;
	horizon: number;
}

export interface RenewalBrief {
	markets: RenewalMarket[];
	savedCount: number;
	unjudgedCount: number;
	unreadCount: number;
	saved: RenewalChange[];
	examples: RenewalChange[];
	ready: RenewalReview[];
}
