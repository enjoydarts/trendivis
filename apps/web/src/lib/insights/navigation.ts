const sections = [
	'overview',
	'today',
	'review',
	'discover',
	'companies',
	'saved',
	'markets',
	'compare',
	'learn',
	'analysis',
	'analyses',
	'ai-settings',
	'ai-costs',
	'signals',
	'market-data',
	'connections',
	'passkeys'
] as const;

export type ResearchSection = (typeof sections)[number];

export function researchSection(routeId: string | null): ResearchSection | null {
	if (routeId === '/') return 'overview';
	const section = routeId?.split('/')[1];
	return sections.find((candidate) => candidate === section) ?? null;
}

export function isResearchTool(section: ResearchSection) {
	return ![
		'today',
		'review',
		'discover',
		'companies',
		'saved',
		'markets',
		'compare',
		'learn'
	].includes(section);
}
