import { createQixiangyunProvider } from './qixiangyun.mjs';

/** Only implemented protocols are selectable. No inferred official-tax URLs. */
export const SUPPORTED_TAX_PROVIDERS = Object.freeze(['qixiangyun']);

export function createTaxProvider(config, { providerId = 'qixiangyun', transport, now } = {}) {
  if (providerId !== 'qixiangyun') throw Object.assign(
    new Error('该税务对接通道尚未实现，未发送网络请求。'),
    { code: 'UNSUPPORTED_PROVIDER', statusCode: 409 },
  );
  return createQixiangyunProvider(config, { transport, now });
}
