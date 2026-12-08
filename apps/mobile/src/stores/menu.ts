import { create } from 'zustand';

/** Whether the D3 menu drawer is open. Any screen inside the tabs can open it. */
interface MenuState {
  open: boolean;
  show: () => void;
  hide: () => void;
}

export const useMenuStore = create<MenuState>()((set) => ({
  open: false,
  show: () => set({ open: true }),
  hide: () => set({ open: false }),
}));
