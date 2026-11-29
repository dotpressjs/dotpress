// @ts-check
import { builtinModules } from 'node:module'
import { defineConfig } from 'eslint/config'
import eslint from '@eslint/js'
import tseslint from 'typescript-eslint'
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended'
import globals from 'globals'

// Packages that must stay runtime-agnostic: Web-standard APIs only.
const RUNTIME_AGNOSTIC_SOURCES = [
  'packages/core/src/**/*.ts',
  'packages/auth/src/**/*.ts',
  'packages/openapi/src/**/*.ts',
  'packages/mailer/src/**/*.ts',
  'packages/events/src/**/*.ts',
  'packages/cache/src/**/*.ts',
  'packages/sms/src/**/*.ts',
]

const NODE_MESSAGE =
  'Node.js modules are not allowed in runtime-agnostic packages.'
const NODE_MODULES = builtinModules.map((name) => ({
  name,
  message: NODE_MESSAGE,
}))
const NODE_PROTOCOL = { group: ['node:*'], message: NODE_MESSAGE }
const NODE_GLOBALS = [
  'error',
  ...[
    'Buffer',
    'process',
    'global',
    'require',
    'module',
    '__dirname',
    '__filename',
    'setImmediate',
    'clearImmediate',
  ].map((name) => ({
    name,
    message: 'Node.js globals are not allowed in runtime-agnostic packages.',
  })),
]

export default defineConfig(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      'dev/**',
      // Output of the website build.
      'website/doc_build/**',
    ],
  },
  eslint.configs.recommended,
  tseslint.configs.recommended,
  eslintPluginPrettierRecommended,
  {
    // Repository scripts run on Node.js.
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: globals.node },
  },
  {
    files: RUNTIME_AGNOSTIC_SOURCES,
    ignores: [
      // Node.js-only command of @dotpress/openapi.
      'packages/openapi/src/cli.ts',
      'packages/openapi/src/bin.ts',
      // nodemailer runs on Node.js only.
      'packages/mailer/src/providers/smtp.ts',
      // Node.js-only command of @dotpress/events.
      'packages/events/src/cli.ts',
      'packages/events/src/bin.ts',
      // AsyncLocalStorage (node:async_hooks), outside the main entry.
      'packages/cache/src/als.ts',
      // argon2id of node:crypto, outside the main entry.
      'packages/auth/src/argon2/**',
      // SAML (node:crypto, @node-saml/node-saml), outside the main entry.
      'packages/auth/src/saml/**',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: NODE_MODULES,
          patterns: [
            NODE_PROTOCOL,
            {
              group: [
                'express',
                'express/*',
                'hono',
                'hono/*',
                'fastify',
                'fastify/*',
                '@hono/*',
                '@fastify/*',
              ],
              message:
                'Runtime-agnostic packages must not depend on an HTTP server. Use an adapter package.',
            },
          ],
        },
      ],
      'no-restricted-globals': NODE_GLOBALS,
    },
  },
  {
    // Main entry of the Hono adapter: Hono and Web-standard APIs only. The
    // Node.js server lives in its `node` entry.
    files: ['packages/adapter-hono/src/**/*.ts'],
    ignores: ['packages/adapter-hono/src/node.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: NODE_MODULES, patterns: [NODE_PROTOCOL] },
      ],
      'no-restricted-globals': NODE_GLOBALS,
    },
  }
)
