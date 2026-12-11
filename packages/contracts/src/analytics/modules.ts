/** The module ids of the master plan (1MM-EXE-00), the owners of screens and events. */
export const MODULE_IDS = [
  'MOD-00',
  'MOD-01',
  'MOD-02',
  'MOD-03',
  'MOD-04',
  'MOD-05',
  'MOD-06',
  'MOD-07',
  'MOD-08',
  'MOD-09',
  'MOD-10',
  'MOD-11',
  'MOD-12',
  'MOD-13',
  'MOD-14',
  'MOD-15',
  'MOD-16',
  'MOD-17',
  'MOD-18',
  'MOD-19',
] as const;
export type ModuleId = (typeof MODULE_IDS)[number];
