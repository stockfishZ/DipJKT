import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from './locales/en.json';
import id from './locales/id.json';
import type { Lang } from '../types';

export const LANG_STORAGE_KEY = 'dipjkt_lang';
export const SUPPORTED_LANGS: readonly Lang[] = ['en', 'id'] as const;

export function getStoredLang(): Lang {
  if (typeof window === 'undefined') {
    return 'en';
  }
  try {
    const saved = window.localStorage.getItem(LANG_STORAGE_KEY);
    if (saved === 'en' || saved === 'id') {
      return saved;
    }
  } catch {
    // Ignore storage access errors (private browsing / restricted contexts)
  }
  return 'en';
}

export function setLanguage(lang: Lang): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = lang;
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(LANG_STORAGE_KEY, lang);
    } catch {
      // Ignore storage access errors
    }
  }
  void i18n.changeLanguage(lang);
}

const initialLang = getStoredLang();

if (typeof document !== 'undefined') {
  document.documentElement.lang = initialLang;
}

void i18n.use(initReactI18next).init({
  resources: {
    en: { translation: en },
    id: { translation: id },
  },
  lng: initialLang,
  fallbackLng: 'en',
  supportedLngs: ['en', 'id'],
  interpolation: {
    escapeValue: false,
  },
  returnNull: false,
});

export default i18n;
