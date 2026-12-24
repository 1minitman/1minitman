import {
  createEffectsCalls,
  isAnimatedRef,
  roleMeets,
  sendableEffects,
  type MessageEffect,
} from './effects';

// MOD-08 (P-0836): the effects catalogue and who may send what.
const effect = (key: string, min: MessageEffect['min_role']): MessageEffect => ({
  key,
  label_key: `fx.${key}`,
  animation_ref: `lottie/${key}`,
  plays_once: true,
  min_role: min,
});
const page = (items: unknown[], next: string | null) => ({
  type: 'message-effects',
  items,
  next_cursor: next,
  prev_cursor: null,
  has_more: next !== null,
});

describe('effects calls', () => {
  it('reads every page of the catalogue, in order', async () => {
    const GET = jest
      .fn()
      .mockResolvedValueOnce({ data: page([effect('confetti', 'CLASSIC')], 'c2') })
      .mockResolvedValueOnce({ data: page([effect('spotlight', 'SUPER')], null) });
    const list = await createEffectsCalls({ GET }).list();
    expect(list.map((e) => e.key)).toEqual(['confetti', 'spotlight']);
    expect(GET).toHaveBeenNthCalledWith(1, '/v1/options/{type}', {
      params: { path: { type: 'message-effects' } },
    });
    expect(GET).toHaveBeenNthCalledWith(2, '/v1/options/{type}', {
      params: { path: { type: 'message-effects' }, query: { cursor: 'c2' } },
    });
  });
});

describe('who may send what', () => {
  const all = [effect('confetti', 'CLASSIC'), effect('spotlight', 'SUPER')];

  it('roles in order: BASIC … SUPER', () => {
    expect(roleMeets('SUPER', 'CLASSIC')).toBe(true);
    expect(roleMeets('CLASSIC', 'CLASSIC')).toBe(true);
    expect(roleMeets('CLASSIC', 'SUPER')).toBe(false);
    expect(roleMeets('ACTIVE', 'CLASSIC')).toBe(false);
  });

  it('nothing without the entitlement; else the rows the role meets (the rest hidden)', () => {
    expect(sendableEffects(all, 'SUPER', false)).toEqual([]);
    expect(sendableEffects(all, null, true)).toEqual([]);
    expect(sendableEffects(all, 'CLASSIC', true).map((e) => e.key)).toEqual(['confetti']);
    expect(sendableEffects(all, 'SUPER', true).map((e) => e.key)).toEqual([
      'confetti',
      'spotlight',
    ]);
  });

  it('only the four refs are drawn', () => {
    expect(isAnimatedRef('lottie/hearts')).toBe(true);
    expect(isAnimatedRef('lottie/fireworks')).toBe(false);
  });
});

describe('a catalogue answer not of the contract’s shape', () => {
  it('is refused, not shown half-read', async () => {
    const GET = jest.fn().mockResolvedValue({ data: page([{ key: 'broken' }], null) });
    await expect(createEffectsCalls({ GET }).list()).rejects.toMatchObject({
      reason: 'bad_response',
    });
  });
});
