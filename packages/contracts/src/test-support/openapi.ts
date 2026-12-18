// Reads the committed OpenAPI documents (the output of `pnpm contracts:generate`), whole: a
// document committed as parts is assembled (openapi-parts.mjs, P-0573).
import { fileURLToPath } from 'node:url';
import { readOpenApiDocument } from '../../scripts/openapi-parts.mjs';
import { PROBLEM_CODES_EXTENSION } from '../routes/operation';
import { SURFACE_NAMES, type SurfaceName } from '../surfaces';

const OPENAPI_DIR = fileURLToPath(new URL('../../openapi', import.meta.url));

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'] as const;

export interface OpenApiResponse {
  content?: Record<string, { schema?: { $ref?: string } }>;
  [key: string]: unknown;
}
export interface OpenApiOperation {
  security?: unknown;
  responses?: Record<string, OpenApiResponse>;
  [key: string]: unknown;
}

/**
 * Documents of routes whose contracts exist but which no surface serves yet (MOD-09-API-01b,
 * P-0483). They get the same declaration and catalogue checks as the surface documents.
 */
export const PLANNED_DOCUMENTS = ['admin-planned'] as const;
export type PlannedDocument = (typeof PLANNED_DOCUMENTS)[number];

/** Every operation of the three surface documents and the planned ones, as "GET /path". */
export const openApiOperations = (): {
  surface: SurfaceName | PlannedDocument;
  id: string;
  operation: OpenApiOperation;
}[] =>
  [...SURFACE_NAMES, ...PLANNED_DOCUMENTS].flatMap((surface) => {
    const doc = readOpenApiDocument(OPENAPI_DIR, surface) as {
      paths: Record<string, Partial<Record<(typeof METHODS)[number], OpenApiOperation>>>;
    } | null;
    if (!doc) throw new Error(`No OpenAPI document ${surface} in packages/contracts/openapi`);
    return Object.entries(doc.paths).flatMap(([path, item]) =>
      METHODS.flatMap((method) => {
        const operation = item[method];
        return operation ? [{ surface, id: `${method.toUpperCase()} ${path}`, operation }] : [];
      }),
    );
  });

/** The registry codes declared by any operation's error responses. */
export const declaredProblemCodes = (): Set<string> =>
  new Set(
    openApiOperations().flatMap(({ operation }) =>
      Object.values(operation.responses ?? {}).flatMap(
        (response) => (response[PROBLEM_CODES_EXTENSION] as string[] | undefined) ?? [],
      ),
    ),
  );
