import { useSyncExternalStore } from 'react';
import { Toaster } from 'sonner';

function subscribeToTheme(onChange: () => void): () => void {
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

function readTheme(): 'dark' | 'light' {
  const root = document.documentElement;
  if (root.matches('.dark, [data-theme="dark"]')) return 'dark';
  if (root.matches('.light, [data-theme="light"]')) return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function AppToaster() {
  const theme = useSyncExternalStore(subscribeToTheme, readTheme);
  return <Toaster theme={theme} position="bottom-right" duration={10_000} closeButton richColors />;
}
