export const ADMIN_BUILTIN_SECTIONS = [
	'auth',
	'database',
	'storage',
	'functions',
	'push',
	'analytics',
	'monitoring',
	'system',
] as const;

export type AdminBuiltinSection = (typeof ADMIN_BUILTIN_SECTIONS)[number];

const ADMIN_BUILTIN_SECTION_SET = new Set<string>(ADMIN_BUILTIN_SECTIONS);

export function isAdminBuiltinSection(value: unknown): value is AdminBuiltinSection {
	return typeof value === 'string' && ADMIN_BUILTIN_SECTION_SET.has(value);
}

export const BUILTIN_SECTION_TITLE_KEYS = {
	auth: 'nav.group.auth',
	database: 'nav.group.database',
	storage: 'nav.group.storage',
	functions: 'nav.group.functions',
	push: 'nav.group.push',
	analytics: 'nav.group.analytics',
	monitoring: 'nav.group.monitoring',
	system: 'nav.group.system',
} as const;
