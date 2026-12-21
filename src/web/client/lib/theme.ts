export type UiTheme = 'system' | 'light' | 'dark';

const UI_THEME_STORAGE_KEY = 'local-openfinance.ui-theme';

export function readUiTheme(): UiTheme {
  const theme = document.documentElement.dataset['theme'];
  return theme === 'light' || theme === 'dark' ? theme : 'system';
}

export function setUiTheme(theme: UiTheme): void {
  const root = document.documentElement;
  root.classList.remove('light', 'dark');
  if (theme === 'system') {
    delete root.dataset['theme'];
  } else {
    root.dataset['theme'] = theme;
  }
  try {
    globalThis.localStorage.setItem(UI_THEME_STORAGE_KEY, theme);
  } catch {
    return;
  }
}

export function initUiTheme(): void {
  try {
    const theme = globalThis.localStorage.getItem(UI_THEME_STORAGE_KEY);
    if (theme === 'system' || theme === 'light' || theme === 'dark') {
      setUiTheme(theme);
    }
  } catch {
    return;
  }
}

export function subscribeToTheme(onChange: () => void): () => void {
  const preference = window.matchMedia('(prefers-color-scheme: dark)');
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-theme'],
  });
  preference.addEventListener('change', onChange);
  return () => {
    preference.removeEventListener('change', onChange);
    observer.disconnect();
  };
}

export function readTheme(): 'dark' | 'light' {
  const root = document.documentElement;
  if (root.matches('.dark, [data-theme="dark"]')) return 'dark';
  if (root.matches('.light, [data-theme="light"]')) return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
