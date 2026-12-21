import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import enUS from '../../../locales/en-US.json' with { type: 'json' };
import ptBR from '../../../locales/pt-BR.json' with { type: 'json' };
import {
  DEFAULT_UI_LOCALE,
  detectBrowserUiLocale,
  type UiLocale,
} from '../../../utils/locale-resolve.js';

const UI_LOCALE_STORAGE_KEY = 'local-openfinance.ui-locale';

export function detectLocale(): UiLocale {
  try {
    const stored = globalThis.localStorage?.getItem(UI_LOCALE_STORAGE_KEY);
    if (stored === 'en-US' || stored === 'pt-BR') {
      return stored;
    }
    const legacy = globalThis.sessionStorage?.getItem(UI_LOCALE_STORAGE_KEY);
    if (legacy === 'en-US' || legacy === 'pt-BR') {
      persistUiLocale(legacy);
      return legacy;
    }
  } catch {
    return detectBrowserUiLocale();
  }
  return detectBrowserUiLocale();
}

export function setUiLocale(locale: UiLocale): void {
  void i18n.changeLanguage(locale);
  persistUiLocale(locale);
}

function persistUiLocale(locale: UiLocale): void {
  try {
    globalThis.localStorage?.setItem(UI_LOCALE_STORAGE_KEY, locale);
    globalThis.sessionStorage?.removeItem(UI_LOCALE_STORAGE_KEY);
  } catch {
    return;
  }
}

export async function initI18n(): Promise<void> {
  await i18n.use(initReactI18next).init({
    resources: {
      'en-US': { translation: enUS },
      'pt-BR': { translation: ptBR },
    },
    lng: detectLocale(),
    fallbackLng: DEFAULT_UI_LOCALE,
    interpolation: { escapeValue: false },
  });
}

export { i18n };
