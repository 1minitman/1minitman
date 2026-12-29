import { describe, expect, test } from 'bun:test';
import {
  NOTIFICATION_ARGUMENTS,
  TEMPLATE_COPY,
  type NotificationArgument,
  type TemplateCode,
  type TemplateCopy,
} from '@1minitman/i18n';
import { ACTOR_TEMPLATES, NAMED_NON_ACTOR_TEMPLATES } from './notification-actors';

// P-1033 (TRX-809): every template whose copy names a person is classified, as about another
// member (`ACTOR_TEMPLATES`, its enqueuer passes `actor`) or not (`NAMED_NON_ACTOR_TEMPLATES`).
// A new template that names someone, or a new argument, fails here until it is classified.
// No database.

/** Arguments that hold a person's name: "the other member, the sender, the inviter". */
const PERSON_ARGUMENTS: readonly NotificationArgument[] = ['name'];

/** Every other argument, none of which names a person. */
const OTHER_ARGUMENTS: readonly NotificationArgument[] = [
  'hours',
  'seconds',
  'message',
  'group',
  'event',
  'when',
  'place',
  'count',
  'plan',
  'amount',
  'receipt',
  'days',
  'date',
  'until',
  'store',
  'device',
  'city',
  'code',
  'minutes',
  'reference',
  'role',
  // P-1179: W08's photos line (a count of photos, never a name).
  'photos',
  'link',
];

const classified = new Set<string>([...ACTOR_TEMPLATES, ...NAMED_NON_ACTOR_TEMPLATES]);

/** The templates whose copy takes a person's name. */
const namingTemplates = (copy: Record<TemplateCode, TemplateCopy>): string[] =>
  Object.entries(copy)
    .filter(([, template]) => template.arguments.some((name) => PERSON_ARGUMENTS.includes(name)))
    .map(([code]) => code);

/** The naming templates in neither list. */
const unclassified = (copy: Record<TemplateCode, TemplateCopy>): string[] =>
  namingTemplates(copy).filter((code) => !classified.has(code));

describe('notification templates about another member (P-1033)', () => {
  test('every argument of the catalogue is known to name a person or not', () => {
    const known: string[] = [...PERSON_ARGUMENTS, ...OTHER_ARGUMENTS];
    expect(new Set(known).size).toBe(known.length);
    expect([...known].sort()).toEqual(Object.keys(NOTIFICATION_ARGUMENTS).sort());
  });

  test('the scan finds the 11 templates that name a person', () => {
    // Positive control: the scan reads the real catalogue.
    expect(namingTemplates(TEMPLATE_COPY)).toEqual([
      'N03',
      'N04',
      'N05',
      'N06',
      'N07',
      'N11',
      'N23',
      'N24',
      'N33',
      'N37',
      'W07',
    ]);
  });

  test('every template that names a person is classified', () => {
    expect(unclassified(TEMPLATE_COPY)).toEqual([]);
  });

  test('a new template that names a person is flagged until it is classified', () => {
    const fixture: Record<TemplateCode, TemplateCopy> = {
      ...TEMPLATE_COPY,
      N99: { arguments: ['name'], email: false, source: 'provisional' },
      N98: { arguments: ['group'], email: false, source: 'provisional' },
    };
    expect(unclassified(fixture)).toEqual(['N99']);
  });

  test('the lists are catalogue codes, apart, and without duplicates', () => {
    for (const code of classified) expect(Object.keys(TEMPLATE_COPY)).toContain(code);
    expect(classified.size).toBe(ACTOR_TEMPLATES.length + NAMED_NON_ACTOR_TEMPLATES.length);
  });

  test('templates caused by a member without naming them carry an actor too', () => {
    // N01 and N02 name nobody; N31 names the group, its inviter is set by 0300.
    for (const code of ['N01', 'N02', 'N31'] as const) expect(ACTOR_TEMPLATES).toContain(code);
  });
});
