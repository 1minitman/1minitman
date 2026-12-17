import { describe, expect, test } from 'bun:test';
import {
  consentKindOf,
  DIFF_CELL_LIMIT,
  diffVersions,
  lineDiff,
  publishRefusal,
  type DiffSide,
  type PublishCandidate,
} from './legal';

// MOD-16-API-01, unit level: the publish rules (plan §4.3 rules 1, 4, 6, 7; offer terms behind
// `offers.enabled`), the line diff and the consent kind of a document.

const NOW = new Date('2026-12-15T12:00:00.000Z');
const DAY = 86_400_000;
const ALL = [{ locale: 'pcm' }, { locale: 'fr' }];

const candidate = (over: Partial<PublishCandidate> = {}): PublishCandidate => ({
  kind: 'terms',
  locale: 'en',
  status: 'draft',
  fallbackToEn: false,
  nativeReviewedAt: null,
  counselReviewRef: 'CR-1',
  isMaterialChange: false,
  reacceptFrom: null,
  ...over,
});
const context = { now: NOW, offersEnabled: false };
const fieldsOf = (refusal: ReturnType<typeof publishRefusal>) =>
  (refusal?.details as { errors: { path: string; code: string }[] }).errors.map(
    (e) => `${e.path}:${e.code}`,
  );

describe('publish rules', () => {
  test('a complete English draft may be published', () => {
    expect(publishRefusal(candidate(), ALL, context)).toBeNull();
  });

  test('rule 1: a published row is 409 already_published; another state is illegal_state', () => {
    expect(publishRefusal(candidate({ status: 'published' }), ALL, context)?.code).toBe(
      'already_published',
    );
    expect(publishRefusal(candidate({ status: 'archived' }), ALL, context)?.code).toBe(
      'illegal_state',
    );
  });

  test('rule 4: Terms, Privacy, Guidelines, biometric notice and offer terms need counsel_review_ref', () => {
    for (const kind of ['terms', 'privacy', 'guidelines', 'biometric_notice']) {
      expect(
        fieldsOf(publishRefusal(candidate({ kind, counselReviewRef: null }), ALL, context)),
      ).toEqual(['counsel_review_ref:required']);
    }
    for (const kind of ['cookies', 'accessibility', 'refund_policy']) {
      expect(publishRefusal(candidate({ kind, counselReviewRef: null }), ALL, context)).toBeNull();
    }
  });

  test('offer terms are not published while offers.enabled is off (OD-01)', () => {
    expect(publishRefusal(candidate({ kind: 'offer_terms' }), ALL, context)?.code).toBe(
      'illegal_state',
    );
    expect(
      publishRefusal(candidate({ kind: 'offer_terms' }), ALL, { now: NOW, offersEnabled: true }),
    ).toBeNull();
  });

  test('rule 6: every locale of the version exists; pcm and fr need a native review', () => {
    expect(fieldsOf(publishRefusal(candidate(), [{ locale: 'fr' }], context))).toEqual([
      'locale:required',
    ]);
    expect(
      (publishRefusal(candidate(), [], context)?.details as { errors: { message: string }[] })
        .errors[0]!.message,
    ).toContain('pcm, fr');
    expect(
      fieldsOf(
        publishRefusal(candidate({ locale: 'pcm' }), [{ locale: 'en' }, { locale: 'fr' }], context),
      ),
    ).toEqual(['native_reviewed_at:required']);
    expect(
      publishRefusal(
        candidate({ locale: 'fr', nativeReviewedAt: NOW }),
        [{ locale: 'en' }, { locale: 'pcm' }],
        context,
      ),
    ).toBeNull();
    // A row marked to show English is never published itself.
    expect(
      fieldsOf(
        publishRefusal(
          candidate({ locale: 'pcm', fallbackToEn: true, nativeReviewedAt: NOW }),
          [{ locale: 'en' }, { locale: 'fr' }],
          context,
        ),
      ),
    ).toEqual(['fallback_to_en:not_allowed']);
  });

  test('rule 7: a material change is re-accepted from at least 14 days after publish', () => {
    expect(fieldsOf(publishRefusal(candidate({ isMaterialChange: true }), ALL, context))).toEqual([
      'reaccept_from:required',
    ]);
    const thirteen = new Date(NOW.getTime() + 13 * DAY);
    expect(
      fieldsOf(
        publishRefusal(candidate({ isMaterialChange: true, reacceptFrom: thirteen }), ALL, context),
      ),
    ).toEqual(['reaccept_from:out_of_range']);
    const fourteen = new Date(NOW.getTime() + 14 * DAY);
    expect(
      publishRefusal(candidate({ isMaterialChange: true, reacceptFrom: fourteen }), ALL, context),
    ).toBeNull();
    // Not a material change: the date is not checked here (the database CHECK still applies).
    expect(publishRefusal(candidate({ reacceptFrom: thirteen }), ALL, context)).toBeNull();
  });

  test('field errors are answered together', () => {
    expect(
      fieldsOf(
        publishRefusal(candidate({ counselReviewRef: null, isMaterialChange: true }), [], context),
      ),
    ).toEqual(['counsel_review_ref:required', 'locale:required', 'reaccept_from:required']);
  });
});

describe('consent kind', () => {
  test('members accept Terms, Privacy and Guidelines; nothing else', () => {
    expect(consentKindOf('terms')).toBe('terms');
    expect(consentKindOf('privacy')).toBe('privacy');
    expect(consentKindOf('guidelines')).toBe('guidelines');
    expect(consentKindOf('cookies')).toBeNull();
    expect(consentKindOf('biometric_notice')).toBeNull();
  });
});

describe('line diff', () => {
  test('equal, removed and added lines, aligned on the common ones', () => {
    expect(lineDiff('a\nb\nc\nd', 'a\nx\nc\nd\ne')).toEqual([
      { op: 'equal', text: 'a' },
      { op: 'remove', text: 'b' },
      { op: 'add', text: 'x' },
      { op: 'equal', text: 'c' },
      { op: 'equal', text: 'd' },
      { op: 'add', text: 'e' },
    ]);
    expect(lineDiff('a\nb\nc', 'b\nc\na')).toEqual([
      { op: 'remove', text: 'a' },
      { op: 'equal', text: 'b' },
      { op: 'equal', text: 'c' },
      { op: 'add', text: 'a' },
    ]);
    expect(lineDiff('x\ny', 'y\nz')).toEqual([
      { op: 'remove', text: 'x' },
      { op: 'equal', text: 'y' },
      { op: 'add', text: 'z' },
    ]);
  });

  test('empty sides', () => {
    expect(lineDiff('', '')).toEqual([]);
    expect(lineDiff('', 'a')).toEqual([{ op: 'add', text: 'a' }]);
    expect(lineDiff('a', '')).toEqual([{ op: 'remove', text: 'a' }]);
  });

  test('past the cell limit the middle is removed then added', () => {
    const size = Math.ceil(Math.sqrt(DIFF_CELL_LIMIT)) + 1;
    const left = Array.from({ length: size }, (_, i) => `l${i}`).join('\n');
    const right = Array.from({ length: size }, (_, i) => `r${i}`).join('\n');
    const lines = lineDiff(`same\n${left}\nend`, `same\n${right}\nend`);
    expect(lines[0]).toEqual({ op: 'equal', text: 'same' });
    expect(lines[1]).toEqual({ op: 'remove', text: 'l0' });
    expect(lines[size + 1]).toEqual({ op: 'add', text: 'r0' });
    expect(lines.at(-1)).toEqual({ op: 'equal', text: 'end' });
    expect(lines).toHaveLength(2 * size + 2);
  });
});

describe('version diff', () => {
  const side = (over: Partial<DiffSide> = {}): DiffSide => ({
    title: 'Terms',
    short_version_md: 'Short',
    body_md: '# One\nText',
    version: '1.0',
    is_material_change: false,
    effective_at: null,
    reaccept_from: null,
    change_summary: null,
    counsel_review_ref: 'CR-1',
    fallback_to_en: false,
    ...over,
  });

  test('changed fields, settings and a summary', () => {
    const diff = diffVersions(
      side(),
      side({ title: 'Terms of use', body_md: '# One\nNew text\nMore', version: '2.0' }),
    );
    expect(diff.fields.map((f) => [f.field, f.changed, f.added, f.removed])).toEqual([
      ['title', true, 1, 1],
      ['short_version_md', false, 0, 0],
      ['body_md', true, 2, 1],
    ]);
    expect(diff.settings).toEqual([{ field: 'version', before: '1.0', after: '2.0' }]);
    expect(diff.summary).toBe('title changed; body_md: +2 −1 lines; version changed');
  });

  test('against nothing: every line added; identical versions: no change', () => {
    const first = diffVersions(null, side());
    expect(first.fields.every((f) => f.removed === 0 && f.added > 0)).toBe(true);
    expect(first.settings).toEqual([
      { field: 'version', before: null, after: '1.0' },
      { field: 'counsel_review_ref', before: null, after: 'CR-1' },
    ]);
    expect(diffVersions(side(), side()).summary).toBe('No change');
  });
});
