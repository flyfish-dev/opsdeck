# OpsDeck release API and download delivery

The production origin is **https://opsdeck.flyfish.group**. The website and its
download/API routes share this origin. This directory does not modify the design
template's protected `worker/index.js`.

The Worker serves a private R2 mirror of already published, verified GitHub
releases. It has no upload endpoint, GitHub token, arbitrary URL parameter, or
client-controlled repository. The only repository is `flyfish-dev/opsdeck`.
Missing R2 configuration produces an honest HTTP 503; it never claims that
GitHub traffic has been mirrored or cached.

## Runtime contract

| Binding | Type | Requirement |
| --- | --- | --- |
| `RELEASE_BUCKET` | Private R2 bucket | Required for API and downloads. Suggested bucket name: `opsdeck-releases`. Keep public `r2.dev` and public bucket access disabled. |
| `ASSETS` | Workers Static Assets | Optional for the default export; serves non-API website paths. A framework entrypoint can instead call `handleReleaseRequest`. |

There are no runtime secrets or configurable origin URLs. `entry.mjs` is the
standalone Worker entrypoint and exports only the default handler. Its dependency
`downloads.mjs` also exports `handleReleaseRequest(request, env, ctx)`, which
returns `null` for paths belonging to the website. To preserve a template Worker,
compose that function in a new entrypoint and delegate non-release paths to the
template's existing `fetch` handler.

The production configuration is `website/wrangler.jsonc`; the guarded deploy
workflow and its required permissions are documented in [website/README.md](../README.md).
The relevant runtime settings are:

```jsonc
{
  "main": "worker/entry.mjs",
  "compatibility_date": "2026-12-10",
  "cache": { "enabled": true },
  "assets": {
    "directory": "dist/client",
    "binding": "ASSETS",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/api", "/api/*", "/downloads", "/downloads/*"]
  },
  "r2_buckets": [{ "binding": "RELEASE_BUCKET", "bucket_name": "opsdeck-releases" }],
  "routes": [{ "pattern": "opsdeck.flyfish.group", "custom_domain": true }]
}
```

Use Wrangler 4.69.0 or later for `cache.enabled`. Cloudflare's **Workers Cache**
runs before Worker execution, streams and caches full 200 responses, and handles
subsequent HEAD/Range requests. It is different from `caches.default` and zone
Cache Rules. This implementation does not clone an 84 MB response or buffer it
in JavaScript. It uses `FixedLengthStream` to preserve the exact content length
through the Workers runtime, with bounded backpressure and an idle timeout.

A cold HEAD request may populate the full outer cache because Workers Cache
internally treats it as GET. Package cacheability must be checked on the deployed
Worker; local Node/Miniflare tests do not establish real edge cache hits.

Official references: [Workers Cache configuration](https://developers.cloudflare.com/workers/cache/configuration/),
[limitations](https://developers.cloudflare.com/workers/cache/limitations/),
[debugging](https://developers.cloudflare.com/workers/cache/debugging/),
[Response content length](https://developers.cloudflare.com/workers/runtime-apis/response/).

## Public HTTP API

| Route | Result |
| --- | --- |
| `GET /api/releases/latest?channel=preview` | Newest mirrored preview. `preview` is the explicit default if the channel is omitted. |
| `GET /api/releases/latest?channel=stable` | Newest mirrored stable release, or 404 if none exists. Preview is never substituted. |
| `GET /api/releases/<tag>` | Immutable, verified release catalog. |
| `GET /downloads/<tag>/<filename>` | Exactly one of that catalog's 24 package files or four metadata files. |

All routes also support HEAD, conditional GET and public CORS without
credentials. Downloads support a single closed, open-ended or suffix byte range,
strong ETags, If-Range, Content-Disposition and 416 with the total size.
Unsupported multiple ranges are permitted to fall back to the complete file.
The configured outer Cloudflare cache can handle more range combinations itself.

Catalog schema:

```json
{
  "schemaVersion": 1,
  "repository": "flyfish-dev/opsdeck",
  "tag": "v0.11.0-preview.7",
  "version": "0.11.0",
  "channel": "preview",
  "sourceCommit": "<40 lowercase hexadecimal characters>",
  "runId": "<original full-release run ID>",
  "releaseId": 123,
  "publishedAt": "2026-12-10T05:30:00Z",
  "releaseUrl": "https://github.com/flyfish-dev/opsdeck/releases/tag/v0.11.0-preview.7",
  "buildUrl": "https://github.com/flyfish-dev/opsdeck/actions/runs/<original run ID>",
  "notes": "<verified release notes>",
  "builds": [
    {
      "platform": "macos",
      "architecture": "arm64",
      "checks": { "native-tests": { "status": "passed", "detail": "..." } },
      "distribution": { "ready": false, "signing": "self-signed", "notarization": "not-notarized", "notes": ["..."] }
    }
  ],
  "packages": [
    {
      "name": "OpsDeck_0.11.0_macos_arm64_dmg.dmg",
      "platform": "macos",
      "architecture": "arm64",
      "kind": "dmg",
      "size": 123,
      "sha256": "<64 lowercase hexadecimal characters>",
      "downloadUrl": "/downloads/v0.11.0-preview.7/OpsDeck_0.11.0_macos_arm64_dmg.dmg",
      "githubUrl": "https://github.com/flyfish-dev/opsdeck/releases/download/v0.11.0-preview.7/OpsDeck_0.11.0_macos_arm64_dmg.dmg"
    }
  ],
  "metadata": [
    { "name": "SHA256SUMS.txt", "size": 123, "sha256": "<64 hex characters>", "downloadUrl": "...", "githubUrl": "..." }
  ]
}
```

The abbreviated example is illustrative, not a published build or fixture to
ship. Every real catalog has exactly six builds, 24 packages and four metadata
entries: `RELEASE_MANIFEST.json`, `RELEASE_NOTES.md`, `SHA256SUMS.txt`, and
`BUILD_PROVENANCE.sigstore.json`. Signing/notarization and checks come from the
published manifest. A stable catalog requires all six `distribution.ready`
values to be the Boolean `true`.

The original release policy's `build` and `package-structure` checks must pass,
and any failed check blocks the catalog. The known optional Windows clean-machine
installer acceptance (`windows-installers-runtime`) and Linux RPM-distribution
runtime acceptance (`rpm-runtime`) may explicitly remain `not-run`; the website
retains and displays those limitations. Essential or unknown `not-run` checks
are rejected. A preview is not relabeled as a fully signed/certified release.

Versioned JSON/downloads use immutable caching. The latest pointer response has
a 30-second browser TTL and a 60-second edge TTL. Errors always use `no-store`:
404 for absent tags/files/channels; 400 for unsupported query arguments; 405 for
write methods; 503 for a missing R2 binding; 502 for missing/corrupted mirrored
objects or storage failure; 504 for storage timeouts. Once response bytes have
started, a broken stream is terminated, not relabeled as a successful shorter
file or replaced with a JSON error. Exact length and the published SHA-256 let
downloaders detect that failure.

`X-OpsDeck-Source: r2-verified-release` describes the backing store, not a cache
hit. Only Cloudflare's real `Cf-Cache-Status: HIT` is evidence of an edge hit.

## Writer credentials and minimum permissions

All writer credentials remain in the trusted GitHub Actions job. The Worker
needs none of them. R2 should already be activated on the permanent account and
the private bucket created for the mirror. Domain/DNS deployment
permissions belong to the separate website deployment workflow, not this writer.

| GitHub setting | Type | Purpose |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Variable or same-named Secret | Actions defaults to the nonsecret account confirmed in the signed-in dashboard, `0602f2b38062606e1a22971acaccd4ee`; a configured value takes precedence. Local commands still require it explicitly. Deployment rechecks zone/account ownership. |
| `OPSDECK_RELEASE_BUCKET` | Optional variable | Private R2 bucket name, default `opsdeck-releases`, shared with website deployment. The implementation uses the default R2 jurisdiction endpoint. |
| `OPSDECK_RELEASE_MIRROR_ENABLED` | Optional variable | Mirror jobs run by default. Only literal `false` deliberately pauses them for operations; no extra enablement confirmation is needed. |
| `CLOUDFLARE_API_TOKEN` | Secret | Reuse only if this existing token already grants the target bucket's object read/write permissions. The script never expands its permissions. |
| `CLOUDFLARE_API_TOKEN_ID` | Optional variable | Existing token ID. If absent, the script reads the token's own account/user verify endpoint; it never lists or creates tokens. |
| `OPSDECK_R2_API_TOKEN` | Optional alternative Secret | Prefer a separate bucket-scoped token if the deployment token lacks R2 permission or should stay out of this workflow. Takes precedence over the deployment token. |
| `OPSDECK_R2_API_TOKEN_ID` | Optional variable | Identity of that dedicated token, or obtained from its own verify endpoint. |
| `R2_ACCESS_KEY_ID` + `R2_SECRET_ACCESS_KEY` | Optional alternative Secrets | Existing R2 S3 credential pair. Both must be supplied together. |
| `R2_SESSION_TOKEN` | Optional Secret | Only when supplying an already temporary S3 credential pair. |
| `GH_TOKEN` | Automatic job environment | `${{ github.token }}` with `contents: read`, `actions: read`, `attestations: read`; no GitHub write permission. |

Only one R2 credential option is necessary. Do not add account-wide R2 admin or
API Token Create permissions just to reduce the number of settings. The required
parent R2 permission is **Object Read & Write**, scoped to the one bucket
(`Workers R2 Storage Bucket Item Write`). A Workers Scripts-only deployment
token cannot grant R2 access.

Missing credentials/configuration fail the mirror job with the exact missing
setting names, never their values. They do not turn it into a green skipped job
that could be mistaken for a successful mirror.

For an R2-capable API token, Cloudflare documents `accessKeyId = token.id` and
`secretAccessKey = SHA256(token.value)`. The script immediately delegates those
parent credentials to a one-hour local HS256 session restricted to the same
bucket, the `objects/` and `catalog/` prefixes, and only `HeadObject`, `GetObject`
and `PutObject`. The session cannot list/delete objects, create buckets or exceed
its parent token's permissions. Derived values remain in memory and are never
printed, written as artifacts, or placed in the public catalog.

Official references: [R2 token permissions and derivation](https://developers.cloudflare.com/r2/api/tokens/),
[temporary credentials](https://developers.cloudflare.com/r2/examples/authenticate-r2-temp-credentials/),
[atomic conditional writes](https://developers.cloudflare.com/r2/api/s3/conditional-operations/).
Wrangler's object upload command is not used because this writer needs explicit
create-only and compare-and-swap conditions.

## Prepare a verified static fallback without R2

From the repository root, with only a read-only `GH_TOKEN`:

```bash
python website/scripts/sync-release.py \
  --prepare-only --channel preview \
  --assets-dir "$RUNNER_TEMP/opsdeck-release-input" \
  --catalog-output website/public/releases/fallback.json
```

To seed the currently published older version, replace `--channel preview` with
`--tag v0.10.1-preview.5`. Source version checking reads `package.json` at that
release's pinned commit, so building the new 0.11.0 website does not invalidate
the older published fallback.

Prepare downloads and verifies the exact 28 public assets, the manifest and
checksums, the original successful full-release run, tag/source binding and the
27 attested files. It exports exactly the API's catalog schema and makes **no R2
requests or writes**. Assets are not extracted or executed. An existing input
directory is reused only if every present file matches its published hash and
size; unknown files, links or modified inputs fail closed. Catalog output must
be outside that exact asset directory.

The website should try the live API first. On an API failure, it can display this
fixed catalog as the last verified version and use `githubUrl`, clearly labeled
as the GitHub backup source. It must not label fallback links as accelerated or
claim this fixed version is necessarily the current latest release. A missing
stable channel (404) should not silently become a preview release.

## Mirror and CI lifecycle

Install the locked, hash-checked writer dependencies and mirror one release:

```bash
python -m pip install -r website/scripts/requirements-release-sync.txt
python website/scripts/sync-release.py \
  --tag v0.10.1-preview.5 \
  --assets-dir "$RUNNER_TEMP/opsdeck-release-input"
```

Omit `--assets-dir` to use an automatically cleaned temporary directory. Passing
the prepare step's directory rechecks and reuses the local files without another
download. The script does not publish or modify a GitHub release.

The sequence is: verify the public source and provenance; write 28 immutable
`objects/<sha256>/<name>` objects using `If-None-Match: *`; stream every R2 object
back and recompute its hash; recheck the source release; create the immutable
version catalog; then compare-and-swap the channel's latest pointer. Existing
version bytes cannot be overwritten. A lower version or older preview run cannot
roll the latest pointer back. Interrupted uploads leave only private objects and
the previously working catalog. Reruns are idempotent when bytes are identical.

`.github/workflows/website-release-sync.yml`:

- Validates Node/Python regressions without network or credentials.
- Uses `workflow_run: completed` for `Build and deploy the OpsDeck website`,
  restricted to successful main-branch runs from this repository. The website
  workflow itself follows full native release success and website pushes. This
  ensures the private bucket exists before the first automatic mirror. Each
  source release's original run, SHA and ID are independently validated through
  GitHub, not inferred from the website/mirror workflow's `GITHUB_SHA`.
- Offers `workflow_dispatch` for the initial existing preview and a six-hour
  reconciliation schedule for a missed trigger.
- Runs writer code from trusted `main`, with serialized mirror jobs and
  conditional R2 writes as the final race protection.
- After mirroring, downloads and hashes all 28 public objects for each exact
  mirrored tag and requires a genuine Cloudflare cache HIT. Retains both receipts.

Do not rely solely on `release.published`: a release created by a workflow's
`GITHUB_TOKEN` does not trigger ordinary new workflow runs. See
[GitHub token event behavior](https://docs.github.com/en/actions/concepts/security/github_token)
and [workflow_run security and origin fields](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run).

Initial deployment prepares the verified fallback, builds and deploys the
website/Worker, then automatically starts the mirror for the existing preview. The API
will honestly return 503 or 404 until its binding/catalog is available. A new
full-platform release triggers the website workflow and its follow-up mirror;
the live API then sees the new pointer after at most its cache TTL. Scheduled or
manual mirrors can update the live pointer without a website redeploy. Website
deployment does not wait for mirror completion and can immediately serve its
verified GitHub fallback while that separate job finishes.

## Verification and deployment acceptance

```bash
node --test website/worker/*.test.mjs
python -m unittest discover -s website/scripts/tests -v
node website/worker/runtime-acceptance.mjs
node website/scripts/check-downloads.mjs https://opsdeck.flyfish.group
```

The first two commands are offline regressions. `runtime-acceptance.mjs` uses
the website's locked Miniflare/workerd dependency after `npm ci --prefix website`
to verify the actual R2/FixedLengthStream/HEAD/206/304/416 runtime behavior with
local fixture bytes and no production storage. The last is **live acceptance**:
it downloads and stream-hashes the largest real package, checks HEAD, 304, Range,
If-Range and 416, and requires an actual later `Cf-Cache-Status: HIT`. It prints
the tag, source SHA, package SHA-256/size and Cloudflare Ray for review. Add
`--all` to hash all 28 public downloads; `--tag=v0.10.1-preview.5` selects an exact
immutable version. Use `--channel=stable` when a fully ready
stable release exists. Do not report production acceleration as verified until
this command succeeds against the real domain.

Cloudflare temporary accounts are not a production substitute: their documented
resource list does not include R2, their static assets are limited to 5 MiB each,
and an unclaimed account/resources are deleted after the 60-minute claim window.
See [temporary-account constraints](https://developers.cloudflare.com/workers/platform/claim-deployments/).
