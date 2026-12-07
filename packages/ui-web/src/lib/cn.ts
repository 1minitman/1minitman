import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

// The type utilities generated from the typography tokens. Without this, tailwind-merge reads
// `text-h1` as a colour and drops it when a colour class such as `text-fg-2` follows.
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      'font-size': [{ text: ['h1', 'h2', 'h3', 'title', 'body', 'body-sm', 'caption', 'label'] }],
    },
  },
});

/** Joins class names and resolves Tailwind conflicts (the last one wins). */
export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));
