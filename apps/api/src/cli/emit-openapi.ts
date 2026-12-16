import { SURFACES } from '@1minitman/contracts';
import { SPLIT_DOCUMENTS, writeOpenApiDocument } from '@1minitman/contracts/openapi-parts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OPENAPI_DEFAULT_VERSION, openApiDocuments } from './openapi-documents';

// Writes one OpenAPI document per surface into packages/contracts/openapi/: one file, or parts
// under openapi/<surface>/ for the large ones (SPLIT_DOCUMENTS, openapi-parts.mjs, P-0573). The
// documents come from openapi-documents.ts, which the contract-freeze test also uses (P-0599).
const documents = openApiDocuments(process.env.APP_VERSION ?? OPENAPI_DEFAULT_VERSION);

const outDir = join(import.meta.dirname, '../../../../packages/contracts/openapi');
mkdirSync(outDir, { recursive: true });
for (const [surface, doc] of Object.entries(documents.surfaces)) {
  const prefix = SPLIT_DOCUMENTS.includes(surface)
    ? `${SURFACES[surface as keyof typeof SURFACES].basePath}/`
    : null;
  const files = writeOpenApiDocument(outDir, surface, doc, prefix);
  console.log(`wrote ${files.length === 1 ? files[0] : `${files.length} parts of ${surface}`}`);
}
// Planned admin routes: contracts only, never served (admin-planned.ts). No client types are
// generated from this document.
const planned = join(outDir, 'admin-planned.json');
writeFileSync(planned, `${JSON.stringify(documents.planned, null, 2)}\n`);
console.log(`wrote ${planned}`);
