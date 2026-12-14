# OpsDeck private cloud service

This independent Worker implements [cloud protocol v1](../docs/CLOUD_SYNC_PROTOCOL.md).
Its fixed origin is `https://sync.opsdeck.flyfish.group/v1`, Worker name is
`opsdeck-cloud`, and its only R2 binding is `CLOUD_DATA` → `opsdeck-cloud-data`.
It does not serve the website, releases, financial plaintext or provider secrets.

## Runtime and durability

Each allowlisted vault has one SQLite-backed `CloudVault` Durable Object. It
keeps only the authentication-key hash, durable object reservations, byte/count
quotas, immutable encrypted-snapshot descriptors and the current head. A bounded
asynchronous queue serializes the entire operation, including R2 calls. SQL
transactions reserve capacity before uploading; a failed or ambiguous upload
retains its charged reservation. A retry of that same hash can finish it safely
after a process restart. No automatic data deletion or quota reclamation occurs.

Uploads and downloads validate every ciphertext byte against its SHA-256. A
snapshot commit validates its complete object set and reads/hashes every object
again before recording immutable history and conditionally advancing the head.
The per-object bound is 4 MiB + 28 bytes. A snapshot has at most 512 unique objects,
including its encrypted manifest, and at most 160 MiB of ciphertext. A vault has
at most 1,000 snapshots and 512,000 object reservations; its configured quota is
at most 2 GiB. The byte and count counters update atomically with reservations or
snapshot rows, so large vaults do not require a whole-table sum on every upload.

Two concurrent valid commits retain both complete snapshots; one advances the
head and the other returns `409 CONFLICT`. An identical retry returns the same
descriptor without promoting old history. `POST /head` is an explicit CAS
operation for conflict resolution. Error bodies expose stable error codes only.
Every response uses `no-store`; the Worker enables neither browser CORS nor
Workers Cache. All unknown vaults are rejected before a Durable Object is created.

## Invitation registry

`vaults.json` contains only explicitly reviewed invitations. No fallback
credential, shared bearer or automatic anonymous account is provisioned. Each
entry has exactly this shape:

```json
{
  "schema": 1,
  "vaults": {
    "<32 lowercase hexadecimal vault ID>": {
      "invitationHash": "<SHA-256 of the UTF-8 invitation token>",
      "quotaBytes": 2147483648
    }
  }
}
```

The invitation token is 32 random bytes in canonical unpadded base64url; only its
SHA-256 goes into this public registry. Invitations and recovery keys must not be
written into git, Actions logs/artifacts or deployment configuration. The
desktop alone creates the recovery/encryption keys. An invitation can claim one
authentication hash; a later claim for another hash is rejected. The service
does not recover or rotate lost recovery keys by reusing the invitation.

### Provision another independent owner/customer space

The offline operator utility generates a new random vault and invitation for
each person. It does not generate a customer's recovery key or contact the
service. Use a private directory outside version control with permissions 0700:

```bash
python3 cloud/scripts/provision-vault.py \
  --registry cloud/vaults.json \
  --invitation-file /absolute/private-directory/customer-invitation.txt \
  --quota-bytes 2147483648
```

The command atomically adds only the public hash/ID/quota to the registry and
writes the full invitation into the specified owner-only 0600 file. It refuses
existing outputs, symbolic links, public directories, concurrent registry
writes and invalid quotas. Its console summary contains no invitation or key.
Review and deploy the public registry change through `cloud-deploy.yml`; simply
creating the offline file does not activate server access. Existing registry
entries and their independent customer spaces are retained.

Deliver that one invitation privately to its intended recipient. In the
desktop's cloud enrollment flow the recipient enters the invitation; the
desktop creates their independent recovery key and shows it for private
safekeeping. The recipient keeps the recovery key for another device or restore;
the operator needs neither that key nor a copy of the customer's financial
data. Reusing another customer's invitation or recovery key does not create an
independent space. A new customer gets a new invitation/vault entry. Once the
invitation is claimed, another recovery key cannot replace the first claim.

## Local validation

```bash
npm ci --prefix cloud
npm test --prefix cloud
python3 -m unittest discover -s cloud/scripts/tests -v
WRANGLER_SEND_METRICS=false npm run check --prefix cloud
```

The Node tests run the actual bundled Worker inside local workerd with R2 and
SQLite Durable Objects. All credentials are generated fixture values and exist
only in the test bundle. Crash/boundary fixtures use Miniflare's explicit local
storage-inspection API; that API is absent from the deployed Worker. Tests cover
unknown/unauthorized vaults, namespace isolation, malformed paths and bodies,
the maximum object size, byte/hash validation, corrupt/missing objects,
concurrent CAS and quota reservations, restart recovery, immutable retries,
pagination and hard limits. These are local runtime checks, not claims of
production synchronization or cross-device acceptance.

`node cloud/scripts/native-roundtrip.mjs` additionally runs the exact ignored
Rust test `cloud_engine::tests::real_workerd_roundtrip` against real local
workerd. It generates one synthetic invitation, writes the fixture into an
owner-only temporary file, exposes a loopback-only HTTP bridge and requires an
actual native upload, download and snapshot commit. It prints only a safe
receipt. Optional `OPSDECK_CLOUD_TEST_RESULT` saves that receipt for CI. The
fixture is removed afterwards; failed native output stays in a private local
diagnostic file and is not uploaded as an artifact. This command requires the
native test target and Rust toolchain to be ready.

## Deployment

`.github/workflows/cloud-deploy.yml` validates cloud changes independently. Its
deployment job accepts only trusted `main` pushes or explicit dispatches in
`flyfish-dev/opsdeck`; pull requests never receive Cloudflare credentials. It
prepares and retains the exact Worker input and hashes before reading Cloudflare
ownership, then deploys only that clean source-bound artifact.

`scripts/deploy-cloudflare.py --output <new-directory>` prepares without a token;
`--preflight` reads account/zone/domain/Worker ownership and private bucket
policy without creating anything. `--deploy` requires the exact trusted clean
CI source and the previously retained artifact. The script refuses foreign
Workers, extra bindings, other hostname/zone consumers, DNS origins and public
R2 access. It does not override DNS/domain ownership or alter access policies.

Only `CLOUDFLARE_API_TOKEN` is injected into the authenticated steps, with the
existing fixed account ID. Deploying code needs the existing Worker deployment
permissions; custom-domain setup needs the approved zone permissions. Inspecting
the existing bucket needs R2 Storage Read. The private `opsdeck-cloud-data`
bucket was provisioned separately; deployment requires it to exist and never
attempts to create a missing bucket. A 403 remains a failure. The script never
creates tokens, expands permissions or substitutes the releases bucket.
Runtime R2 access uses the binding and needs no S3 credential or Cloudflare API
token inside the Worker or desktop.

After upload, the script reads back the exact bindings and source marker and
checks HTTPS health with no redirects or caching. Health and deployment are not
customer data acceptance: production validation still needs a real authorized
invitation, authenticated encrypted roundtrip, wrong-credential refusal,
conflict handling and desktop restore verification. A deployment with an empty
registry cannot perform a customer roundtrip until an invitation is provisioned.

Reference APIs: [SQLite Durable Objects](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/),
[R2 bindings](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/),
[private/public bucket policy](https://developers.cloudflare.com/r2/buckets/public-buckets/),
[custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/),
[bucket creation permissions](https://developers.cloudflare.com/api/r2/buckets/methods/create/).
