import { create } from 'zustand';
import type { BirthFields } from '@/lib/sign-up/birthday';
import type { Gender, Intention, Interest } from '@/lib/sign-up/setup-calls';

/**
 * What the set-up screens (MOD-03-MOB-05) hold while the member moves back and forth, so Back
 * never loses input (plan §5, "Set-up"). Memory only: nothing is written to disk, and a cold start
 * resumes at the step the API keeps, with empty fields.
 */
interface SetUpState {
  birth: BirthFields;
  gender: Gender | null;
  interest: Interest | null;
  intention: Intention | null;
  setBirth: (birth: BirthFields) => void;
  setGender: (gender: Gender) => void;
  setInterest: (interest: Interest) => void;
  setIntention: (intention: Intention) => void;
  clear: () => void;
}

const EMPTY = {
  birth: { day: '', month: '', year: '' },
  gender: null,
  interest: null,
  intention: null,
} as const;

export const useSetUpStore = create<SetUpState>()((set) => ({
  ...EMPTY,
  setBirth: (birth) => set({ birth }),
  setGender: (gender) => set({ gender }),
  setInterest: (interest) => set({ interest }),
  setIntention: (intention) => set({ intention }),
  clear: () => set({ ...EMPTY }),
}));
