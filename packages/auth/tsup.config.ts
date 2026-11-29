import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    argon2: 'src/argon2/index.ts',
    testing: 'src/testing/index.ts',
    conformance: 'src/conformance/index.ts',
    messages: 'src/messages/index.ts',
    passkeys: 'src/passkeys/index.ts',
    oauth: 'src/oauth/index.ts',
    sso: 'src/sso/index.ts',
    saml: 'src/saml/index.ts',
  },
  format: ['esm'],
  target: 'es2022',
  platform: 'neutral',
  dts: true,
  sourcemap: true,
  clean: true,
  // Keep `node:` in the bundles: Deno and Cloudflare Workers need it.
  removeNodeProtocol: false,
  external: [/^node:/],
})
