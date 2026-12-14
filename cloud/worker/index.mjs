import registry from '../vaults.json';
import { failure, json, requireValue, route, validateAllowlist } from './protocol.mjs';
export { CloudVault } from './vault.mjs';

export default {
  async fetch(request, env) {
    try {
      const target = route(request);
      if (target.health) return json({ protocol: 1, service: 'opsdeck-cloud' });
      const allowlist = validateAllowlist(registry);
      // Unknown vaults never instantiate Durable Objects or touch R2. The
      // finite, reviewed invitation registry is the provisioning boundary.
      requireValue(Object.hasOwn(allowlist, target.vaultId), 404, 'NOT_FOUND');
      requireValue(env.VAULTS && env.CLOUD_DATA, 503, 'NOT_CONFIGURED');
      if (target.resource !== 'activate') requireValue(/^Bearer [0-9a-f]{64}$/.test(request.headers.get('authorization') || ''), 401, 'UNAUTHORIZED');
      return await env.VAULTS.get(env.VAULTS.idFromName(target.vaultId)).fetch(request);
    } catch (error) { return failure(error); }
  },
};
