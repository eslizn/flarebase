export type BuiltinLocale = 'en' | 'zh-CN';

export type LocalizedString = string | Record<string, string>;

export type TranslationParams = Record<string, string | number | boolean | null | undefined>;

export interface AdminI18nMeta {
	defaultLocale?: string;
	locales: string[];
	messages: Record<string, Record<string, string>>;
}

export type MessageDict = Record<string, string>;
