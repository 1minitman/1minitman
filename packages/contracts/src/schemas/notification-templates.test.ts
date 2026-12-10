import { describe, expect, test } from 'bun:test';
import {
  AdminTemplateCodeParamsSchema,
  AdminTemplateCreateSchema,
  AdminTemplatePatchSchema,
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
