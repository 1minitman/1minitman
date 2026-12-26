/**
 * One `Intl.DateTimeFormat` per locale and set of options, made once and reused (P-1103, survey
 * P-1097 item 2b). Building a formatter is the costly part on Hermes; a list that formats a time
 * per row on every render built one per row each time.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

export const dateFormatter = (
  tag: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat => {
  const key = `${tag}\u0000${JSON.stringify(options)}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(tag, options);
    formatters.set(key, formatter);
  }
  return formatter;
};
