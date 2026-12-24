// Types for openapi-parts.mjs (the OpenAPI documents committed as parts, P-0573).

/** The documents written as parts. The others stay one file each. */
export declare const SPLIT_DOCUMENTS: readonly string[];

/** First segments whose paths under one record are a part of their own, `<segment>-id` (P-0711). */
export declare const RECORD_PARTS: readonly string[];

/** First segments whose paths go to another part by their second segment (P-0854). */
export declare const SUBSEGMENT_PARTS: Readonly<Record<string, Readonly<Record<string, string>>>>;

/**
 * The part a path belongs to: its first segment after `prefix` (with `-id` when the segment is
 * in `RECORD_PARTS` and the next one is a path parameter; the part `SUBSEGMENT_PARTS` names for
 * its second segment), or `_root` outside it.
 */
export declare const partKey: (path: string, prefix: string) => string;

/** The files of a split document, by file name, in write order. */
export declare const splitDocument: (doc: object, prefix: string) => Map<string, unknown>;

/**
 * The whole document `name`, read through `read(file)` (a path under `openapi/`; null when the
 * file does not exist), in either layout. Null when the document does not exist.
 */
export declare const assembleDocument: (
  read: (file: string) => string | null,
  name: string,
) => unknown;

/** For each path of a split document in `dir`, its part's base name; null when not split. */
export declare const openApiPartOfPath: (dir: string, name: string) => Map<string, string> | null;

/** The whole document `name` from the OpenAPI directory `dir`, in either layout; null if absent. */
export declare const readOpenApiDocument: (dir: string, name: string) => unknown;

/** Writes the document as parts when `prefix` is given, else as one file. Returns the files. */
export declare const writeOpenApiDocument: (
  dir: string,
  name: string,
  doc: object,
  prefix?: string | null,
) => string[];
