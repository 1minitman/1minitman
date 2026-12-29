// Types of scripts/spa-security-headers.mjs, for the apps' Vite configs and tests.
import type { Plugin } from 'vite';

/**
 * An app's own sources, per directive. No keyword source, bare scheme or `*` is taken, but for
 * RUNTIME_STYLES in `style`.
 */
export interface ExtraSources {
  script?: readonly string[];
  style?: readonly string[];
  img?: readonly string[];
  /** Present: a media-src of 'self' blob: and these; absent: media falls back to default-src. */
  media?: readonly string[];
  connect?: readonly string[];
  /** Absent or empty: frame-src 'none'. */
  frame?: readonly string[];
}

/** `'unsafe-inline'`, taken in style-src alone: styles React components inject at run time. */
export const RUNTIME_STYLES: "'unsafe-inline'";

export interface PolicyOptions {
  scriptHashes?: readonly string[];
  /** The API the app calls; its origin goes into connect-src. */
  apiUrl?: string | undefined;
  /** The Sentry DSN, when reporting is on; its origin (the ingest host) goes into connect-src. */
  sentryDsn?: string | undefined;
  extra?: ExtraSources;
}

export interface SpaSecurityHeadersOptions extends Omit<PolicyOptions, 'scriptHashes'> {
  /** Named in the file's first line. */
  generator: string;
  referrerPolicy: string;
  crossOriginOpenerPolicy: string;
  /** Files whose exact text may appear as an inline script; allowed by hash. */
  allowedInlineScripts?: readonly URL[];
}

export function originOf(address: string | undefined, name: string): string | undefined;
export function contentSecurityPolicy(options: PolicyOptions): string;
export function headersFile(options: {
  csp: string;
  referrerPolicy: string;
  crossOriginOpenerPolicy: string;
  generator: string;
}): string;
export function writeSecurityHeaders(
  outDir: string,
  options: SpaSecurityHeadersOptions,
): Promise<string>;
/** The settings a build loaded: Vite's `config.env`. */
export type BuildEnv = Readonly<Record<string, string | undefined>>;
export default function spaSecurityHeaders(
  options: (env: BuildEnv) => SpaSecurityHeadersOptions,
): Plugin;
