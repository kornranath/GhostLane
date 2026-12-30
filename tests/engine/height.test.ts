import { describe, expect, it } from 'vitest';
import { parseHeight } from '../../src/state/height';

describe('parseHeight', () => {
  it('reads metres and centimetres, with a point or a comma', () => {
    for (const s of ['1.8', '1,8', '1.80 m', '180', '180cm', ' 180 CM ']) expect(parseHeight(s)).toBeCloseTo(1.8, 10);
  });
  it('tells a blank apart from something it cannot read', () => {
    expect(parseHeight('  ')).toBeUndefined();
    for (const s of ['5.9', "5'11", '18', '1.8.0', 'tall', '180m', '-1.8']) expect(parseHeight(s)).toBeNull();
  });
});
