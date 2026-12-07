import { describe, expect, it, vi } from 'vitest';
import { SEQUENCE_TIMEOUT_MS, createShortcutHandler, type Shortcut } from './shortcuts';

const setup = (singleKey = true) => {
  const runs = {
    help: vi.fn(),
    palette: vi.fn(),
    members: vi.fn(),
    overview: vi.fn(),
    close: vi.fn(),
  };
  const shortcuts: Shortcut[] = [
    { keys: '?', run: runs.help },
    { keys: 'mod+k', run: runs.palette },
    { keys: 'g m', run: runs.members },
    { keys: 'g o', run: runs.overview },
    { keys: 'Escape', run: runs.close, always: true },
  ];
  let time = 0;
  const handler = createShortcutHandler({
    shortcuts: () => shortcuts,
    singleKeyEnabled: () => singleKey,
    now: () => time,
  });
  const press = (
    key: string,
    init: KeyboardEventInit = {},
    target: HTMLElement = document.body,
  ) => {
    const event = new KeyboardEvent('keydown', { key, cancelable: true, bubbles: true, ...init });
    Object.defineProperty(event, 'target', { value: target });
    handler(event);
    return event;
  };
  return { runs, press, wait: (ms: number) => (time += ms) };
};

describe('shortcut handler', () => {
  it('runs a single key and stops the browser default', () => {
    const { runs, press } = setup();
    expect(press('?').defaultPrevented).toBe(true);
    expect(runs.help).toHaveBeenCalledOnce();
  });

  it('runs Ctrl + K and Cmd + K, in either letter case', () => {
    const { runs, press } = setup();
    press('k', { ctrlKey: true });
    press('K', { metaKey: true });
    expect(runs.palette).toHaveBeenCalledTimes(2);
    press('k');
    expect(runs.palette).toHaveBeenCalledTimes(2);
  });

  it('runs a two-key sequence, and only inside one second', () => {
    const { runs, press, wait } = setup();
    press('g');
    wait(SEQUENCE_TIMEOUT_MS);
    press('m');
    expect(runs.members).toHaveBeenCalledOnce();

    press('g');
    wait(SEQUENCE_TIMEOUT_MS + 1);
    press('o');
    expect(runs.overview).not.toHaveBeenCalled();
  });

  it('forgets the first key when the second matches nothing', () => {
    const { runs, press } = setup();
    press('g');
    press('x');
    press('m');
    expect(runs.members).not.toHaveBeenCalled();
  });

  it('never fires a single key or a sequence while typing, but Ctrl + K and Esc still work', () => {
    const { runs, press } = setup();
    const input = document.createElement('input');
    const area = document.createElement('textarea');
    const select = document.createElement('select');
    for (const field of [input, area, select]) {
      press('?', {}, field);
      press('g', {}, field);
      press('m', {}, field);
    }
    expect(runs.help).not.toHaveBeenCalled();
    expect(runs.members).not.toHaveBeenCalled();
    press('k', { ctrlKey: true }, input);
    press('Escape', {}, input);
    expect(runs.palette).toHaveBeenCalledOnce();
    expect(runs.close).toHaveBeenCalledOnce();
  });

  it('with single-key shortcuts off, only modified keys and "always" keys fire', () => {
    const { runs, press } = setup(false);
    press('?');
    press('g');
    press('m');
    expect(runs.help).not.toHaveBeenCalled();
    expect(runs.members).not.toHaveBeenCalled();
    press('k', { metaKey: true });
    press('Escape');
    expect(runs.palette).toHaveBeenCalledOnce();
    expect(runs.close).toHaveBeenCalledOnce();
  });

  it('leaves Alt combinations and unknown keys to the browser', () => {
    const { runs, press } = setup();
    expect(press('?', { altKey: true }).defaultPrevented).toBe(false);
    expect(press('z').defaultPrevented).toBe(false);
    expect(runs.help).not.toHaveBeenCalled();
  });
});
