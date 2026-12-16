import { RoleMatrixExportRequestSchema } from '@1minitman/contracts';
import { describe, expect, it } from 'vitest';
import { MATRIX_MODULE, matrixExportBody } from './matrix-export';

describe('matrixExportBody', () => {
  it('sends CSV and the trimmed reason, as the contract takes it', () => {
    const body = matrixExportBody('  Quarterly access review  ');
    expect(body).toEqual({ format: 'csv', reason: 'Quarterly access review' });
    expect(RoleMatrixExportRequestSchema.parse(body)).toEqual(body);
  });

  it('names the matrix module of the export list', () => {
    expect(MATRIX_MODULE).toBe('A05');
  });
});
