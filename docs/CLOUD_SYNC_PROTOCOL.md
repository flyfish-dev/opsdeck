# OpsDeck private cloud protocol v1

Implementation contract, 2026-12-14. Service origin is fixed to
`https://sync.opsdeck.flyfish.group/v1`. The desktop does not accept an arbitrary
cloud URL. The service owns a separate, private `opsdeck-cloud-data` R2 bucket;
release artifacts and financial data never share the same bucket.

HTTPS uses rustls with both bundled public certificate authorities and the
operating system's trusted certificate store, including an administrator's
configured corporate proxy roots. Certificate and hostname verification stay
enabled; neither renderer input nor the cloud protocol can inject a trust root.

The desktop recovery-key export shares a durable private-file writer with the
financial exports. It creates a unique staging file beside the selected target
(Unix mode `0600`), writes all bytes and explicitly flushes the file before
renaming. Unix then calls directory `fsync`; Windows requests a same-volume
`MoveFileExW` with `REPLACE_EXISTING | WRITE_THROUGH` and inherits the selected
directory's ACL. Failed writes never report a saved key. A failed directory
flush after rename leaves the newly written file available but returns an
unconfirmed-save error; cleanup only removes the unique staging path. This I/O
runs on a blocking worker, preserving the application's UI responsiveness.

## Identity and cryptography

- A vault is a random 16-byte identifier written as 32 lowercase hexadecimal
  characters. It contains one formal desktop workspace, never demo data.
- An invitation is `ODI1.<vaultId>.<token>`, where token is 32 random bytes,
  base64url without padding. Operator configuration stores only SHA-256 of the
  UTF-8 token plus the vault ID and quota; no customer name or financial data.
- A recovery key is `ODK1.<vaultId>.<secret>.<checksum>`. Secret is 32 CSPRNG bytes,
  base64url without padding. Checksum is the first eight lowercase hexadecimal
  characters of SHA-256 of the ASCII prefix before the final dot.
- The client alone generates the recovery secret. HKDF-SHA256 uses the ASCII
  vault ID as salt and distinct info strings `opsdeck.cloud.v1.encryption` and
  `opsdeck.cloud.v1.authentication`, producing separate 32-byte keys.
- Authorization is `Bearer <lowercase-hex authentication key>`. The server
  stores SHA-256 of that UTF-8 bearer string, never the recovery/encryption key.
- Each object uses AES-256-GCM with a fresh random 12-byte nonce and AAD
  `opsdeck.cloud.v1|<vaultId>`. Wire bytes are nonce followed by ciphertext and
  the 16-byte tag. A plaintext chunk is at most 4 MiB. Its object ID is the
  SHA-256 of the entire encrypted wire object. Nonces are never derived from
  content, time, revision or counters. Same-vault cached ciphertext may be reused
  only after its hash and authenticated plaintext have been checked.
- The manifest is encrypted with the same envelope. It describes the document
  and each attachment separately, preserving attachment deduplication across
  document changes. Plaintext digests and financial identifiers stay encrypted.
- Recovery keys never enter status events, URLs, logs, localStorage, SQLite
  documents, public Actions artifacts or financial backups. Optional persistence
  uses the OS credential store. An unavailable keychain leaves the vault locked
  after restart and requires the recovery key again.

## HTTP resources

All authenticated responses use `Cache-Control: no-store`. No anonymous object
uploads, public bucket access, redirects, browser CORS access or arbitrary paths
are accepted. Bearer verification precedes storage access. A durable coordinator
per vault serializes mutations and keeps authentication, reservations and heads.

| Method and path (under `/v1`) | Contract |
|---|---|
| `GET /health` | Public service/schema readiness, no identifiers or secrets |
| `POST /vaults/{id}/activate` | `{invitation: token, authHash}`; allowlisted invitation claim, same-hash retries idempotent; different later claims rejected |
| `PUT /vaults/{id}/objects/{cipherHash}` | Immutable bounded bytes, hash verified, quota reserved durably before write, read back before acknowledgement |
| `GET /vaults/{id}/objects/{cipherHash}` | Exact authenticated vault object; clients recheck hash and AEAD |
| `GET /vaults/{id}/head` | `{snapshot,usedBytes,quotaBytes,snapshotCount}`; snapshot may be null |
| `POST /vaults/{id}/snapshots` | `{id,baseSnapshotId,manifestHash,objectHashes}`; all referenced objects must be complete, then compare-and-set head |
| `GET /vaults/{id}/snapshots?cursor=...` | `{snapshots,cursor}`, newest first, bounded pages of 50 |
| `GET /vaults/{id}/snapshots/{id}` | One immutable complete descriptor |
| `POST /vaults/{id}/head` | Explicit confirmed conflict resolution `{snapshotId,expectedHeadSnapshotId}`; compare-and-set only |

Descriptors contain `{id,baseSnapshotId,manifestHash,objectHashes,createdAt,head}`.
`createdAt` is server time and `head` is calculated against current head. A
successful snapshot commit returns `{snapshot,headSnapshotId}`. Repeating an
identical commit never advances an older snapshot back to head. A conflict
returns HTTP 409 with `{code:"CONFLICT",snapshot,headSnapshotId}` and keeps the
completed conflicting snapshot available. Changed content under an existing ID
is rejected. Server heads are opaque snapshot IDs; local revision numbers from
different devices are never compared as a synchronization ordering mechanism.

An object is at most 4 MiB + 28 bytes; a snapshot references at most 512 unique
objects including its encrypted manifest and totals at most 160 MiB. A vault has
an explicit operator quota (default 2 GiB), at most 1,000 snapshots and 512,000
object reservations. Quota errors stop uploads without deleting earlier
history. This initial release does not silently expire or prune recovery points.

## Local durability and recovery

Every successful formal document save queues its revision in the same SQLite
transaction, even while disconnected. The worker activates only after explicit
cloud enrollment. A successful upload acknowledges only its captured revision;
a later local save remains queued. Retrying uses a persistent encrypted spool,
bounded exponential backoff and the original base head. Lost responses are
resolved by idempotent reads/retries, not by unconditional overwrites.

Snapshots read the document and referenced blob originals in one consistent
SQLite view. Every attachment's size and SHA-256 must match. Restore reconstructs
the existing complete `.ibiz9` portable format, rechecks authentication, digests,
format and financial invariants, and requires an explicit preview confirmation.
The current document is preserved as a local recovery point in the same CAS
transaction as replacement. Ordinary uploads do not block editing. Unsaved
forms, imports and an updater installation preparation block a restore.

Enrollment on a device with an existing remote head does not upload an empty or
unrelated local workspace. It asks the user to restore a cloud snapshot or
explicitly keep the local workspace as a new head, retaining the remote history.
Preparing a restore suspends upload; cancellation restores the prior state only
when no local change or remote conflict was discovered. A changed local document
or a known conflict stays paused. Immediately before local replacement the native
client checks the real cloud head again. Finishing verifies the actual saved local document and rechecks the cloud head
before allowing upload of a new recovery point. A newer cloud head causes a
visible conflict. Crash recovery remains paused when a restore was unfinished.

Conflict resolution commits the base head, pause state, previous upload-ticket
removal, fresh outbox revision and engine metadata in one SQLite transaction.
An acknowledged upload whose metadata cleanup was interrupted is recovered by
reading its immutable server descriptor, without creating another ticket or
clearing a more recent local revision. Idle connected devices poll the cloud head
at most once per minute; a manual check runs immediately. No cloud revision is
silently applied to a local book.

"Synced" means a complete encrypted snapshot was accepted and verified by the
server and read back by the client. It applies only to saved documents. The UI
always distinguishes local persistence, queued work and last cloud confirmation;
it makes no zero-loss promise while offline or before upload completes.
