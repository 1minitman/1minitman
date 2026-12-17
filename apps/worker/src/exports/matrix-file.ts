import { csvField, guardCell } from './audit-file';

// The permission matrix export ([ADM A05] "Export CSV", GAP-MOD01-42, TRX-184): the page's grid
// as a file. One row per permission, grouped by domain; one column per live role, system roles
// first and then by name, as `/access/matrix` shows them. A cell holds the permission's allowed
// scope kinds when the role has it ("global country city") and is empty when it does not. No
// personal data: keys, names, domains and scope kinds only.

/** `admin_exports.module` and `kind` of a matrix export (GAP-MOD01-57). */
export const MATRIX_MODULE = 'A05';
export const MATRIX_KIND = 'role_matrix';

export interface MatrixPermission {
  key: string;
  domain: string;
  allowed_scopes: readonly string[];
}
export interface MatrixRole {
  id: string;
  name: string;
  is_system: boolean;
}
export interface MatrixData {
  permissions: readonly MatrixPermission[];
  /** Live roles only: a retired role is not on the page either. */
  roles: readonly MatrixRole[];
  /** `role_id` and `permission_key` of every `admin_role_permissions` row. */
  holds: readonly { role_id: string; permission_key: string }[];
}

/** Every text cell gets the formula guard (TRX-118): role names are typed by admins. */
const cell = (value: string) => csvField(guardCell(value));
const line = (cells: readonly string[]) => `${cells.map(cell).join(',')}\r\n`;

/** The file and its row count (permissions; the header is not counted). */
export const matrixCsv = (data: MatrixData): { text: string; rowCount: number } => {
  const roles = [...data.roles].sort(
    (a, b) => Number(b.is_system) - Number(a.is_system) || a.name.localeCompare(b.name, 'en'),
  );
  const permissions = [...data.permissions].sort(
    (a, b) =>
      (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
  const held = new Set(data.holds.map((hold) => `${hold.role_id}|${hold.permission_key}`));
  let text = line(['domain', 'permission', ...roles.map((role) => role.name)]);
  for (const permission of permissions) {
    text += line([
      permission.domain,
      permission.key,
      ...roles.map((role) =>
        held.has(`${role.id}|${permission.key}`) ? permission.allowed_scopes.join(' ') : '',
      ),
    ]);
  }
  return { text, rowCount: permissions.length };
};

/** `roles/{export_id}.csv`: one key per export, so a retry replaces the same object. */
export const matrixExportKey = (exportId: string) => `roles/${exportId}.csv`;
