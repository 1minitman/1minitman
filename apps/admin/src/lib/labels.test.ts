import { describe, expect, it } from 'vitest';
import {
  chartLabels,
  dataTableLabels,
  dateRangeLabels,
  diffLabels,
  errorStateLabels,
  filterBarLabels,
  formatDuration,
  formatSla,
  maskedValueLabels,
  mediaViewerLabels,
  stepUpLabels,
  validationMessage,
  voiceNoteLabels,
} from './labels';

describe('formatDuration', () => {
  it.each([
    [0, '0 min'],
    [59, '59 min'],
    [60, '1 h 0 min'],
    [312, '5 h 12 min'],
  ])('%i minutes reads "%s"', (minutes, text) => {
    expect(formatDuration(minutes)).toBe(text);
  });
});

describe('formatSla', () => {
  it('words each state', () => {
    expect(formatSla('on-track', 312)).toBe('5 h 12 min left');
    expect(formatSla('due-soon', 45)).toBe('Due in 45 min');
    expect(formatSla('overdue', 25)).toBe('Overdue by 25 min');
  });
});

describe('validationMessage', () => {
  it.each([
    ['too_small', 'Title: enter a value.'],
    ['required', 'Title: enter a value.'],
    ['too_big', 'Title: too long.'],
    ['invalid_format', 'Title: check the format.'],
    [undefined, 'Title: check the format.'],
  ])('a %s failure reads "%s"', (type, text) => {
    expect(validationMessage({ type }, 'Title')).toBe(text);
  });
});

describe('label sets', () => {
  it('fill their placeholders', () => {
    const table = dataTableLabels(50);
    expect(table.selectAllOnPage).toBe('Select all 50 on this page');
    expect(table.selectRow('Adaeze (…3f2a)')).toBe('Select Adaeze (…3f2a)');
    expect(table.sortBy('Joined')).toBe('Sort by Joined');
    expect(mediaViewerLabels('Photos').position(2, 5)).toBe('2 of 5');
    expect(maskedValueLabels('phone number').revealInContext).toBe('Reveal phone number');
    expect(chartLabels('Day').category).toBe('Day');
  });

  it('leave no label empty', () => {
    const sets = [
      errorStateLabels(),
      filterBarLabels(),
      dateRangeLabels().presets,
      diffLabels(),
      voiceNoteLabels('Voice note'),
      stepUpLabels(),
    ];
    for (const set of sets) {
      for (const value of Object.values(set)) expect(value).not.toBe('');
    }
  });
});
