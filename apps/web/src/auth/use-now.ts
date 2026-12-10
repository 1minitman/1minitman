import { useEffect, useState } from 'react';

/** The time now, ticking each second while `running`: for X1's and L3's countdowns. */
export const useNow = (running: boolean) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
};
