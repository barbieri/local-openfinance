import { describe, expect, it } from 'vitest';
import { labelContrastColor } from '../src/web/client/components/labels/label-colors.js';

describe('label foreground contrast', () => {
  it('uses light foregrounds for dark blue and purple, and dark foregrounds for pale hues', () => {
    expect(labelContrastColor('#1714a3')).toBe('#ffffff'); // Vestuário
    expect(labelContrastColor('#7b5a96')).toBe('#ffffff'); // Viagens
    expect(labelContrastColor('#0000ff')).toBe('#ffffff');
    expect(labelContrastColor('#800080')).toBe('#ffffff');
    expect(labelContrastColor('#c4b5fd')).toBe('#000000');
    expect(labelContrastColor('#ffffff')).toBe('#000000');
  });
});
