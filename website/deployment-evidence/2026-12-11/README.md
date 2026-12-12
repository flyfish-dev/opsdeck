# Cloudflare production acceptance — 2026-12-11

This evidence records the deployed website and the verified release available
at the time of each check. It does not promote a later native release whose
build or platform verification has not passed.

## Later acceptance records

The sections below preserve the earlier `v0.11.1-preview.16` deployment and
bootstrap history. The final 2026-12-11 website and `v0.11.2-preview.19`
distribution are recorded separately in
[final-distribution-acceptance.json](../../../docs/release-verification/website-final-2026-12-11/final-distribution-acceptance.json).
That record binds website source `bea9f9031f8dfa9386dbc8205b49b6b5eb86a6d3`
to [deployment run 48791568673](https://github.com/flyfish-dev/opsdeck/actions/runs/48791568673)
and [mirror run 48792038537](https://github.com/flyfish-dev/opsdeck/actions/runs/48792038537),
including all 28 public file hashes and an independent cold-cache transfer.

A subsequent scheduled
[mirror run 48900234349](https://github.com/flyfish-dev/opsdeck/actions/runs/48900234349)
completed successfully on 2026-12-11 at 23:46 UTC. Its mirror job
`150389365240` again recorded all 28 public files verified for the same
preview.19 source, with an actual cache HIT and no advancement of the latest
pointer. The retained artifact is `opsdeck-release-mirror-48900234349-1`, ID
`16582766834`, SHA-256
`e60f6baede6a75b08905fb87057d2457c1bc7dddbacefeea64b7fd527f30b34c`.
This is a separate later check; none of the historical receipts below has
been rewritten. Evidence for subsequent application or website changes must
be recorded separately in the [current release handoff](../../../docs/RELEASE_HANDOFF.md).

## Verified production state

- Website and isolated public practice app: `a5ae1948ca345fc79b4fac301624daad9a5fd5b2`.
- Public origin: https://opsdeck.flyfish.group/.
- Practice app: https://opsdeck.flyfish.group/demo/.
- Download release: `v0.11.1-preview.16`, built from
  `5a592b21ba0ccb002e43fc5309d3b125aa568128`.
- 24 packages and 4 metadata files, totaling **373,902,566 bytes**.
- Private R2 bucket remains `opsdeck-releases`; no public R2 domain or
  workers.dev URL was enabled.

The website workflow retained the complete source-bound artifact before its
write, used the existing ownership checks, and verified the public marker,
catalog, homepage and demo HTML bytes. The demo response has exactly the
dedicated CSP with `connect-src 'none'`, including after overlapping header
rules are applied. The main site's policy still excludes inline styles.

## Source records

| Check | GitHub run | Retained result |
| --- | --- | --- |
| First successful normal website deployment | [48756458743](https://github.com/flyfish-dev/opsdeck/actions/runs/48756458743) | `normal-deployment-29.json` |
| Website and demo deployment | [48757248814](https://github.com/flyfish-dev/opsdeck/actions/runs/48757248814) | `demo-deployment-30.json` |
| R2 mirror, readback and all 28 public file hashes | [48757666541](https://github.com/flyfish-dev/opsdeck/actions/runs/48757666541) | `preview16-mirror.json`, `preview16-public-download-acceptance.json` |
| Independent later HTTPS readback | Local read-only verification at the JSON timestamp | `independent-demo-catalog-readback.json` |
| Real browser download and file hash | Browser download button, followed by filesystem SHA-256 | `browser-download-verification.json` and the two JPEG screenshots |

`evidence-index.json` lists the exact artifact IDs and ZIP SHA-256 values.
The downloaded archives were checked against these values before extraction.

The successful public acceptance hashed every file and checked Content-Length,
ETag and Content-Disposition. It also checked HEAD, conditional 304, Range /
If-Range and 416 behavior on the largest package. A real ranged response had
`Cf-Cache-Status: HIT`, Ray `a6839785cba9c942-IAD`. The independent later check
observed another real HIT, Ray `a68422807bbc2592-ORD`. These are actual public
Cloudflare responses; local workerd tests are separate and are not counted as
edge-cache evidence.

The browser download of `OpsDeck_0.11.1_windows_x64_setup.exe` matched the
catalog and the checksum displayed in the UI. The installer was downloaded
only, not executed. Native installation and runtime acceptance belong to the
release workflow and its platform evidence.

## Initialization reconciliation

The reviewed bootstrap plan was run in
[48755252539](https://github.com/flyfish-dev/opsdeck/actions/runs/48755252539).
The single authorized apply was
[48755781629](https://github.com/flyfish-dev/opsdeck/actions/runs/48755781629).
It staged and verified version `ea20d453-b705-4884-b002-48fa0c1bf80c`, then sent
one promotion request. The post-response shape assertion failed. The retained
failure observation showed new deployment
`065ac1cd-a381-4fb2-8de0-47c675f8a4eb` serving that exact version at 100%.

The failed record is preserved unchanged as `bootstrap-attempt-9.json`.
The promotion was not replayed, automatically rolled back or relabeled as a
successful workflow. `bootstrap-independent-public-readback.json` independently
verified all retained static bytes at the public origin after the promotion.
The subsequent successful normal deployments establish that the ordinary
ownership and deployment path works. The original POST response was not
retained, so these records do not assert a specific optional field caused its
shape mismatch.

The first mirror attempt
[48756883546](https://github.com/flyfish-dev/opsdeck/actions/runs/48756883546)
completed R2 verification but its public download stream closed early. It is
not counted as public acceptance. The later complete successful run cited above
read back the same immutable mirror and hashed all public files successfully.

## Reverification

```bash
node website/scripts/check-downloads.mjs https://opsdeck.flyfish.group \
  --all --tag=v0.11.1-preview.16
```

This reads the real public files. A changed catalog, truncated payload,
incorrect hash or missing genuine cache HIT causes failure. Preserve fresh
results separately when a new release or website source is deployed.
