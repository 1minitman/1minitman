import { describe, expect, test } from 'bun:test';
import {
  AdminTemplateCodeParamsSchema,
  AdminTemplateCreateSchema,
  AdminTemplatePatchSchema,
  AdminTemplatePreviewRequestSchema,
  AdminTemplateTestSendRequestSchema,
  AdminTestPushDestinationSchema,
  AdminTestSmsDestinationSchema,
  AdminTestSmsVerifySchema,
  NEW_TEMPLATE_CODE_PATTERN,
} from './notification-templates';

// MOD-11-API-04a (TRX-152): the admin template bodies.

const reason = 'a synthetic reason';
const create = {
  code: 'N37',
  category_key: 'security',
  trigger_desc: 'when it happens',
  channels: ['email'],
  title_key: 'notif.n37.title',
  body_key: 'notif.n37.body',
  deep_link: '/account',
  reason,
};

describe('admin template schemas', () => {
  test('new codes are N37 to N99; any seeded code is a valid path', () => {
    for (const code of ['N37', 'N40', 'N99'])
      expect(NEW_TEMPLATE_CODE_PATTERN.test(code)).toBe(true);
    for (const code of ['N36', 'N01', 'W01', 'N100']) {
      expect(NEW_TEMPLATE_CODE_PATTERN.test(code)).toBe(false);
    }
    expect(AdminTemplateCodeParamsSchema.safeParse({ code: 'W08' }).success).toBe(true);
    expect(AdminTemplateCodeParamsSchema.safeParse({ code: 'X01' }).success).toBe(false);
  });

  test('a create defaults bypass off and active on, and refuses required channels', () => {
    expect(AdminTemplateCreateSchema.parse(create)).toMatchObject({
      bypass_quiet_hours: false,
      is_active: true,
    });
    expect(AdminTemplateCreateSchema.safeParse({ ...create, required_channels: [] }).success).toBe(
      false,
    );
    expect(AdminTemplateCreateSchema.safeParse({ ...create, channels: [] }).success).toBe(false);
    expect(
      AdminTemplateCreateSchema.safeParse({ ...create, channels: ['email', 'email'] }).success,
    ).toBe(false);
    expect(AdminTemplateCreateSchema.safeParse({ ...create, throttle_rule: 'x' }).success).toBe(
      false,
    );
  });

  test('a patch takes any editable field and a reason; throttle_rule is read-only', () => {
    expect(AdminTemplatePatchSchema.safeParse({ reason, required_channels: [] }).success).toBe(
      true,
    );
    expect(AdminTemplatePatchSchema.safeParse({ reason, email_template: null }).success).toBe(true);
    expect(
      AdminTemplatePatchSchema.safeParse({ reason, required_channels: ['sms', 'sms'] }).success,
    ).toBe(false);
    expect(AdminTemplatePatchSchema.safeParse({ reason, throttle_rule: 'x' }).success).toBe(false);
    expect(AdminTemplatePatchSchema.safeParse({ is_active: true }).success).toBe(false);
  });
});

// MOD-11-API-04b (TRX-164): the preview and test-send bodies.
describe('template preview and test-send schemas', () => {
  const preview = (body: unknown) => AdminTemplatePreviewRequestSchema.safeParse(body);

  test('a preview defaults to no values for a member, and takes string, number and boolean values', () => {
    expect(preview({}).data).toEqual({ params: {}, recipient_kind: 'member' });
    expect(preview({ params: { name: 'Ada', count: 2, on: true } }).success).toBe(true);
  });

  test('at most 30 sample values, each named like an ICU argument', () => {
    const values = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`v${i}`, 'x']));
    expect(preview({ params: values(30) }).success).toBe(true);
    expect(preview({ params: values(31) }).success).toBe(false);
    expect(preview({ params: { 'bad name': 'x' } }).success).toBe(false);
    expect(preview({ params: { name: { nested: true } } }).success).toBe(false);
  });

  test('locales and channels are each listed once; unknown fields are refused', () => {
    expect(preview({ locales: ['en', 'fr'] }).success).toBe(true);
    expect(preview({ locales: ['en', 'en'] }).success).toBe(false);
    expect(preview({ locales: [] }).success).toBe(false);
    expect(preview({ channels: ['sms', 'sms'] }).success).toBe(false);
    expect(preview({ to: 'x@example.test' }).success).toBe(false);
  });

  test('a test send needs a locale and a reason, and names no recipient', () => {
    const send = (body: unknown) => AdminTemplateTestSendRequestSchema.safeParse(body);
    expect(send({ locale: 'en', reason }).data).toEqual({
      locale: 'en',
      params: {},
      recipient_kind: 'member',
      channel: 'email',
      reason,
    });
    expect(send({ locale: 'en' }).success).toBe(false);
    expect(send({ reason }).success).toBe(false);
    expect(send({ locale: 'en', reason, to: 'x@example.test' }).success).toBe(false);
    // P-1423: push and SMS too; never a destination in the body.
    expect(send({ locale: 'en', reason, channel: 'sms' }).data?.channel).toBe('sms');
    expect(send({ locale: 'en', reason, channel: 'whatsapp' }).success).toBe(false);
    expect(send({ locale: 'en', reason, channel: 'sms', number: '+2348000000000' }).success).toBe(
      false,
    );
  });

  test('P-1423: test destinations: an Expo token; an E.164 number; a six-digit code', () => {
    expect(
      AdminTestPushDestinationSchema.safeParse({ token: 'ExponentPushToken[abc-123]', reason })
        .success,
    ).toBe(true);
    expect(AdminTestPushDestinationSchema.safeParse({ token: 'abc', reason }).success).toBe(false);
    expect(
      AdminTestSmsDestinationSchema.safeParse({ number: '+2348012345678', reason }).success,
    ).toBe(true);
    expect(AdminTestSmsDestinationSchema.safeParse({ number: '08012345678', reason }).success).toBe(
      false,
    );
    expect(AdminTestSmsVerifySchema.safeParse({ code: '123456', reason }).success).toBe(true);
    expect(AdminTestSmsVerifySchema.safeParse({ code: '12345', reason }).success).toBe(false);
  });
});
