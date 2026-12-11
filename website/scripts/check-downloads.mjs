#!/usr/bin/env node
/** Live acceptance: stream and hash a real package, then prove an edge HIT. */
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { validateCatalog } from '../worker/downloads.mjs';

function requireCheck(condition, message) { if (!condition) throw new Error(message); }
async function readBytes(response, expectedSize, expectedSha, assetUrl) {
  requireCheck(response.body, 'Download response has no body');
  const hash = createHash('sha256');
  const reader = response.body.getReader();
  let size = 0;
  const started = performance.now();
  const prefix = Buffer.alloc(Math.min(32, expectedSize));
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      requireCheck(size + value.byteLength <= expectedSize, 'Download exceeded its catalog length');
      if (size < prefix.length) prefix.set(value.subarray(0, prefix.length - size), size);
      hash.update(value); size += value.byteLength;
    }
    requireCheck(size === expectedSize && hash.digest('hex') === expectedSha, 'Public download SHA-256 or length mismatch');
    return prefix;
  } catch (cause) {
    const error = new Error(`Public download verification failed for ${assetUrl}: ${cause.message}`, { cause });
    error.transfer = {
      url: assetUrl, receivedBytes: size, expectedBytes: expectedSize,
      elapsedMilliseconds: Math.round(performance.now() - started), status: response.status,
      contentLength: response.headers.get('content-length'), etag: response.headers.get('etag'),
      cacheStatus: response.headers.get('cf-cache-status'), cloudflareRay: response.headers.get('cf-ray'),
    };
    throw error;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function verifyDownloadSite(baseUrl, { channel = 'preview', tag, all = false, fetcher = fetch } = {}) {
  const base = new URL(baseUrl);
  requireCheck(base.protocol === 'https:' && !base.username && !base.password && !base.search && !base.hash,
    'Use the HTTPS website origin without credentials, query, or fragment');
  const request = (path, init = {}) => fetcher(new URL(path, base), {
    ...init, redirect: 'error', signal: AbortSignal.timeout(180000),
    headers: {
      'Accept-Encoding': 'identity',
      'User-Agent': 'OpsDeck-download-verification/1.0 (+https://github.com/flyfish-dev/opsdeck)',
      ...init.headers,
    },
  });
  requireCheck(['stable', 'preview'].includes(channel), 'Invalid release channel');
  requireCheck(tag === undefined || /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-preview\.[1-9]\d*)?$/.test(tag), 'Invalid exact release tag');
  const api = await request(tag ? `/api/releases/${tag}` : `/api/releases/latest?channel=${channel}`);
  requireCheck(api.status === 200, `Release API returned HTTP ${api.status}; mirror/cache readiness is not established`);
  requireCheck(Number(api.headers.get('content-length')) <= 4 * 1024 * 1024, 'Release catalog exceeds its bound');
  const catalog = validateCatalog(await api.json(), tag);
  requireCheck(tag !== undefined || catalog.channel === channel, 'Release API silently changed the selected channel');
  const largest = [...catalog.packages].sort((a, b) => b.size - a.size)[0];
  const selected = all ? [...catalog.packages, ...catalog.metadata] : [largest];
  let cacheEvidence;
  for (const asset of selected) {
    const full = await request(asset.downloadUrl);
    requireCheck(full.status === 200, `Public package returned HTTP ${full.status}: ${asset.name}`);
    requireCheck(full.headers.get('content-length') === String(asset.size), `Incorrect Content-Length: ${asset.name}`);
    const etag = `"sha256-${asset.sha256}"`;
    requireCheck(full.headers.get('etag') === etag, `Incorrect ETag: ${asset.name}`);
    requireCheck(full.headers.get('content-disposition') === `attachment; filename="${asset.name}"`, 'Incorrect download filename');
    const prefix = await readBytes(full, asset.size, asset.sha256, new URL(asset.downloadUrl, base).href);
    if (asset.name !== largest.name) continue;
    const head = await request(asset.downloadUrl, { method: 'HEAD' });
    requireCheck(head.status === 200 && head.headers.get('content-length') === String(asset.size), 'HEAD metadata mismatch');
    const conditional = await request(asset.downloadUrl, { headers: { 'If-None-Match': etag } });
    requireCheck(conditional.status === 304, 'Conditional GET did not return 304');
    // A successful cache.put or Cache-Control directive is not evidence of a
    // hit. Require Cloudflare's actual response status on a later same-URL GET.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 1000));
      const ranged = await request(asset.downloadUrl, { headers: { Range: `bytes=0-${prefix.length - 1}`, 'If-Range': etag } });
      requireCheck(ranged.status === 206, `Range download returned HTTP ${ranged.status}`);
      requireCheck(ranged.headers.get('content-range') === `bytes 0-${prefix.length - 1}/${asset.size}`, 'Range offsets or total length mismatch');
      requireCheck(Buffer.from(await ranged.arrayBuffer()).equals(prefix), 'Cached range bytes differ from the verified full file');
      if (ranged.headers.get('cf-cache-status') === 'HIT') {
        cacheEvidence = { asset: asset.name, size: asset.size, sha256: asset.sha256, cacheStatus: 'HIT',
          cloudflareRay: ranged.headers.get('cf-ray'), etag };
        break;
      }
    }
    requireCheck(cacheEvidence, 'No real Cf-Cache-Status: HIT observed; do not claim acceleration is verified');
    const unsatisfied = await request(asset.downloadUrl, { headers: { Range: `bytes=${asset.size}-` } });
    requireCheck(unsatisfied.status === 416 && unsatisfied.headers.get('content-range') === `bytes */${asset.size}`,
      'Unsatisfiable range did not return the correct 416 response');
  }
  return { origin: base.origin, tag: catalog.tag, sourceCommit: catalog.sourceCommit, verifiedAssets: selected.length, cacheEvidence };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const baseUrl = args.find((argument) => argument.startsWith('https://')) ?? 'https://opsdeck.flyfish.group';
  const channelArg = args.find((argument) => argument.startsWith('--channel='));
  const tagArg = args.find((argument) => argument.startsWith('--tag='));
  try {
    const result = await verifyDownloadSite(baseUrl, { all: args.includes('--all'), channel: channelArg?.split('=')[1] ?? 'preview', tag: tagArg?.slice(6) });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`Download acceptance failed: ${error.message}`);
    const causeCode = error.cause?.code ?? error.cause?.cause?.code;
    if (error.transfer) console.error(JSON.stringify({ transfer: error.transfer,
      cause: { name: typeof error.cause?.name === 'string' ? error.cause.name.slice(0, 80) : undefined,
        code: typeof causeCode === 'string' ? causeCode.slice(0, 80) : undefined } }));
    process.exitCode = 1;
  }
}
