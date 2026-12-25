import { config as coreConfig } from '@andera-top/worker-core/dist/config'

interface BaseWorkerConfig {
  baseWorkerSpecificConfig: {
    allowIgnoreSslErrors: boolean
    allowPrivateAddresses: boolean
  }
  port: number
  websocketPort: number
  requestBodyLimit: string
}

export type Config = typeof coreConfig & BaseWorkerConfig

export const config: Config = {
  ...coreConfig,
  baseWorkerSpecificConfig: {
    allowIgnoreSslErrors: process.env.ALLOW_IGNORE_SSL_ERRORS === 'true',
    allowPrivateAddresses: process.env.ALLOW_PRIVATE_ADDRESSES === 'true',
  },
  port: parseInt(process.env.PORT || '3000', 10),
  websocketPort: parseInt(process.env.WEBSOCKET_PORT || '3001', 10),
  requestBodyLimit: process.env.REQUEST_BODY_LIMIT || '10mb',
}
