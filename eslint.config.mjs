import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import nativeA11y from './apps/mobile/scripts/eslint-native-a11y.mjs';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// Workspace boundaries, shared by every rule block below (a later block replaces an earlier
// one for the same rule, so each block that sets no-restricted-imports includes these).
const workspaceBoundaries = [
  {
    regex: '^(\\.\\./)+(apps|packages)/',
    message: 'Import another workspace by its package name (@1minitman/...), not by path.',
  },
  {
    group: ['@1minitman/*/src', '@1minitman/*/src/**', '@1minitman/*/dist/**'],
    message: "Use the package's public exports (see its package.json), not its internal files.",
  },
  {
    group: [
      '@1minitman/api',
      '@1minitman/worker',
      '@1minitman/admin',
      '@1minitman/web',
      '@1minitman/site',
      '@1minitman/mobile',
    ],
    message: 'Apps are deployables: nothing imports an app. Move shared code to a package.',
  },
];

// No string-built SQL (see the block that uses it). Kept as a list so a later block that also
// sets no-restricted-syntax can include it: a later block replaces the rule, it does not add.
const noStringBuiltSql = [
  {
    selector: "CallExpression[callee.property.name='unsafe']",
    message:
      'No string-built SQL: use a tagged template (sql`... ${value}`) so values are parameters.',
  },
  {
    selector: "CallExpression[callee.object.name='sql'][callee.property.name='raw']",
    message: 'No string-built SQL: sql.raw() runs text as SQL. Use sql`...` or sql.identifier().',
  },
];

const RAW_COLOUR =
  '/#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\\b|\\b(?:rgba?|hsla?|oklch|oklab)\\(/';
const ARBITRARY_TYPE = '/\\b(?:text|leading|tracking|rounded)-\\[/';
const rawColourMessage =
  'No raw colour in a component: use a semantic token class (bg-surface, text-fg-2, border-border-strong). See 1MM-STD-04 and packages/tokens.';
const arbitraryTypeMessage =
  'No hand-written type or radius value: use the token classes (text-h1 to text-label, rounded-sm to rounded-xl). See 1MM-STD-20.';

/**
 * Design tokens only (1MM-STD-04 section 17, GAP-STD04-01): no raw hex, rgb() or hsl() colour
 * and no arbitrary font size, line height, letter spacing or radius in web or native UI code
 * (native since P-1327). To bring another workspace under the rule, add its glob to `files`.
 */
const designTokensOnly = {
  name: '1minitman/design-tokens-only',
  files: [
    'apps/admin/**/*.{ts,tsx}',
    'apps/web/**/*.{ts,tsx}',
    'packages/ui-web/**/*.{ts,tsx}',
    'apps/site/**/*.ts',
    'apps/mobile/**/*.{ts,tsx}',
    'packages/ui-native/**/*.{ts,tsx}',
  ],
  rules: {
    'no-restricted-syntax': [
      'error',
      ...noStringBuiltSql,
      { selector: `Literal[value=${RAW_COLOUR}]`, message: rawColourMessage },
      { selector: `TemplateElement[value.raw=${RAW_COLOUR}]`, message: rawColourMessage },
      { selector: `Literal[value=${ARBITRARY_TYPE}]`, message: arbitraryTypeMessage },
      { selector: `TemplateElement[value.raw=${ARBITRARY_TYPE}]`, message: arbitraryTypeMessage },
    ],
  },
};

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.turbo/**',
      '**/.astro/**',
      '**/.expo/**',
      '**/coverage/**',
      '**/*.gen.ts',
      'packages/contracts/src/generated/**',
      'packages/db/.introspected/**',
      // Astro files are checked by `astro check` (pnpm typecheck).
      '**/*.astro',
      'apps/mobile/*.config.js',
      'packages/ui-native/*.config.js',
      'apps/mobile/expo-env.d.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      'no-console': 'off',
    },
  },
  {
    files: ['apps/{admin,web,mobile}/**/*.{ts,tsx}', 'packages/ui-*/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: reactHooks.configs.recommended.rules,
  },
  {
    // Workspace boundaries. Packages are used through their package name and declared exports:
    // never by a relative path into another workspace, never by reaching into its src folder,
    // and one app never imports another app.
    files: ['apps/**/*.{ts,tsx}', 'packages/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: workspaceBoundaries,
        },
      ],
    },
  },
  {
    // Architecture rule: a module is used through its index, never through its inner folders.
    files: ['apps/api/src/**/*.ts'],
    ignores: ['apps/api/src/modules/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...workspaceBoundaries,
            {
              group: ['**/modules/*/*/**'],
              message: "Import from the module's index (modules/<name>), not from inside it.",
            },
          ],
        },
      ],
    },
  },
  {
    // Clean architecture: domain and application code never import HTTP or infrastructure.
    files: ['apps/api/src/modules/*/domain/**/*.ts', 'apps/api/src/modules/*/application/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...workspaceBoundaries,
            {
              group: [
                'hono',
                'hono/*',
                '@hono/*',
                'drizzle-orm',
                'drizzle-orm/*',
                'postgres',
                'bun',
                '**/infrastructure/**',
                '**/http/**',
              ],
              message:
                'Domain and application layers depend on ports only, never on frameworks or adapters.',
            },
          ],
        },
      ],
    },
  },
  {
    // Type-checked rules for server code and packages (REP-022, GAP-STD16-03): a promise is
    // awaited or handled, a switch over a union covers every member, and `any` does not leak.
    files: ['apps/api/src/**/*.ts', 'apps/worker/src/**/*.ts', 'packages/*/src/**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        { considerDefaultExhaustiveForUnions: true },
      ],
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/no-unsafe-enum-comparison': 'error',
      '@typescript-eslint/no-unsafe-unary-minus': 'error',
    },
  },
  {
    // In tests, asymmetric matchers (expect.any, expect.objectContaining) are typed `any` by
    // bun:test, so passing or assigning them is expected. Every other type-checked rule holds.
    files: [
      'apps/api/src/**/*.test.ts',
      'apps/worker/src/**/*.test.ts',
      'packages/*/src/**/*.test.{ts,tsx}',
    ],
    rules: {
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
    },
  },
  {
    // No string-built SQL (TR §13.1, THR-46, GAP-STD11-02). Queries use tagged templates, which
    // send every value as a parameter. `unsafe()` (postgres.js) and `sql.raw()` (Drizzle) take
    // text as SQL, so they are allowed only in the migration and roles tooling of packages/db,
    // which runs checked-in files, and in tests, which build throwaway fixtures.
    files: ['apps/**/*.{ts,tsx}', 'packages/**/*.{ts,tsx}'],
    ignores: [
      'packages/db/src/migrator.ts',
      'packages/db/src/cli/**',
      '**/*.test.ts',
      '**/test-*.ts',
    ],
    rules: {
      'no-restricted-syntax': ['error', ...noStringBuiltSql],
    },
  },
  designTokensOnly,
  {
    // The one exception (LOG-04 REP-020 (a)): Expo reads the app's splash and icon background
    // colours as plain hex from app.config.ts at build time, before any token or theme exists.
    // That file is build configuration, not a component.
    name: '1minitman/design-tokens-only/app-config',
    files: ['apps/mobile/app.config.ts'],
    rules: { 'no-restricted-syntax': ['error', ...noStringBuiltSql] },
  },
  {
    // Accessibility for React Native (P-1383, GAP-STD04-02, 1MM-STD-04 section 13): a pressable has
    // a role and a label, an image is described or hidden, a text field has a label, a tab screen
    // names its tab button (P-1403). Errors, never
    // warnings; an exception is an inline disable that says why. Tests render fixtures and are not
    // checked. The rules and their tests are in apps/mobile/scripts.
    name: '1minitman/native-a11y',
    files: ['apps/mobile/src/**/*.tsx', 'packages/ui-native/src/**/*.tsx'],
    ignores: ['**/*.test.tsx'],
    plugins: { '1minitman-a11y': nativeA11y },
    rules: {
      '1minitman-a11y/pressable-role-and-label': 'error',
      '1minitman-a11y/image-label-or-hidden': 'error',
      '1minitman-a11y/text-input-label': 'error',
      '1minitman-a11y/tab-screen-label': 'error',
    },
  },
  prettier,
);
