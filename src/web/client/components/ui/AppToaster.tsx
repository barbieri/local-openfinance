import { useSyncExternalStore } from 'react';
import { Toaster } from 'sonner';
import { readTheme, subscribeToTheme } from '../../lib/theme.js';

export function AppToaster() {
  const theme = useSyncExternalStore(subscribeToTheme, readTheme);
  return <Toaster theme={theme} position="bottom-right" duration={10_000} closeButton richColors />;
}
