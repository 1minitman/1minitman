import { FLAG_DEFAULTS, useFlagsStore } from './flags';

afterEach(() => useFlagsStore.getState().reset());

describe('shell flags', () => {
  it('shows the Groups tab until told otherwise', () => {
    expect(FLAG_DEFAULTS['groups.enabled']).toBe(true);
    expect(useFlagsStore.getState().flags['groups.enabled']).toBe(true);
  });

  it('keeps calls off until told otherwise (P-0816)', () => {
    expect(FLAG_DEFAULTS['calls.enabled']).toBe(false);
    useFlagsStore.getState().setFlags({ 'calls.enabled': true });
    expect(useFlagsStore.getState().flags).toEqual({
      'groups.enabled': true,
      'calls.enabled': true,
      'spotlight.enabled': false,
      'registration.open': true,
      'payments.flutterwave_link_out': false,
    });
  });

  it('keeps Spotlight off until the configuration turns it on (P-0910)', () => {
    expect(FLAG_DEFAULTS['spotlight.enabled']).toBe(false);
    useFlagsStore.getState().setFlags({ 'spotlight.enabled': true });
    expect(useFlagsStore.getState().flags['spotlight.enabled']).toBe(true);
  });

  it('takes the values it is given and keeps the ones it is not', () => {
    useFlagsStore.getState().setFlags({ 'groups.enabled': false });
    expect(useFlagsStore.getState().flags['groups.enabled']).toBe(false);

    useFlagsStore.getState().setFlags({});
    expect(useFlagsStore.getState().flags['groups.enabled']).toBe(false);
  });

  it('goes back to the defaults on reset', () => {
    useFlagsStore.getState().setFlags({ 'groups.enabled': false });
    useFlagsStore.getState().reset();
    expect(useFlagsStore.getState().flags).toEqual(FLAG_DEFAULTS);
  });
});

test('the web-checkout link-out is off until the configuration turns it on (P-1110, MOD-10)', () => {
  expect(FLAG_DEFAULTS['payments.flutterwave_link_out']).toBe(false);
});
