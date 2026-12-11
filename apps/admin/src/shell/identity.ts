/**
 * How the user menu names the signed-in admin (board A-A04e): initials in the avatar, and the
 * e-mail with all but its first letter hidden, so a screen shared or looked over shows no full
 * address.
 */
export const initials = (name: string): string => {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0], words.at(-1)] : words;
  return letters
    .map((word) => [...(word ?? '')][0] ?? '')
    .join('')
    .toLocaleUpperCase();
};

export const maskedEmail = (email: string): string => {
  const at = email.lastIndexOf('@');
  if (at < 1) return '••••';
  return `${[...email][0]}••••${email.slice(at)}`;
};
