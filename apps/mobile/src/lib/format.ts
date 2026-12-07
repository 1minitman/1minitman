/**
 * Fills the `{name}` places of a catalogue message. A place with no value is left as written,
 * so a missing value is seen in review instead of printing "undefined".
 */
export const fillMessage = (message: string, values: Record<string, string | number>): string =>
  message.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : whole,
  );
