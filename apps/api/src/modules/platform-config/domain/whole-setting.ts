// P-1008 (TRX-784): a whole-number key read through `getOr`, held to the bounds its row carries
// (migration 0290), so a value the console would refuse never reaches a reader; a value missing,
// not whole or out of bounds reads as the coded fallback.

export interface WholeSetting {
  fallback: number;
  min: number;
  max: number;
}

export const wholeWithin = (value: unknown, setting: WholeSetting): number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= setting.min &&
  value <= setting.max
    ? value
    : setting.fallback;
