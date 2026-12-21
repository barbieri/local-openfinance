import type { CSSProperties } from 'react';

/** Choose the foreground with the greatest WCAG contrast against an opaque label hue. */
export function labelContrastColor(color: string): '#000000' | '#ffffff' {
  const channels = color.replace('#', '').match(/.{2}/g);
  if (channels?.length !== 3) return '#ffffff';
  const linear = channels.map((channel) => {
    const value = Number.parseInt(channel, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const luminance =
    (linear[0] ?? 0) * 0.2126 + (linear[1] ?? 0) * 0.7152 + (linear[2] ?? 0) * 0.0722;
  return luminance > 0.179 ? '#000000' : '#ffffff';
}

/** Preserve the light tint while using an opaque, contrasting chip in dark mode. */
export function labelBadgeStyle(color: string, tint = '20'): CSSProperties {
  return {
    '--label-color': color,
    '--label-contrast': labelContrastColor(color),
    '--label-tint': `${color}${tint}`,
  } as CSSProperties;
}
