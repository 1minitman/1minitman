/** Port: something the service depends on and can ask "are you there?". */
export interface DependencyProbe {
  readonly name: 'database' | 'redis' | 'migrations' | 'worker';
  /** Resolves when the dependency answers; rejects otherwise. */
  ping(): Promise<void>;
  /**
   * P-1022 (TRX-798): above this many ms an answer is reported as slow (still `up`; the instance
   * stays ready, as every instance shares the dependency and a slow one is no reason to drain
   * them all). Read at each check.
   */
  slowAfterMs?(): number;
}

export interface DependencyStatus {
  status: 'up' | 'down';
  latency_ms?: number;
  detail?: string;
}
