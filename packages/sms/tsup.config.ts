import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    twilio: 'src/providers/twilio.ts',
    telnyx: 'src/providers/telnyx.ts',
    vonage: 'src/providers/vonage.ts',
    ovhcloud: 'src/providers/ovhcloud.ts',
    brevo: 'src/providers/brevo.ts',
    'aws-sns': 'src/providers/aws-sns.ts',
  },
  format: ['esm'],
  target: 'es2022',
  platform: 'neutral',
  dts: true,
  sourcemap: true,
  clean: true,
})
