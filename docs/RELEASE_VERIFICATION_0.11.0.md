# OpsDeck public prerelease verification

Release: https://github.com/flyfish-dev/opsdeck/releases/tag/v0.11.0-preview.6
Release ID: 476482726
Source commit: `8b78b692228364b666b37e28775c73f6f372680b`
Workflow: https://github.com/flyfish-dev/opsdeck/actions/runs/48520045040 (run number 6)

Verified **28 / 28** public downloads: 24 packages + 4 metadata files; **373,937,490 bytes** streamed.
All GitHub SHA-256 and size metadata matched. 26 SHA256SUMS entries and 27 signed provenance subjects matched.
The release remains a preview. This check does not assert trusted Windows signing, Apple notarization or production tax-provider acceptance.

## Native workflow jobs

| Job | Conclusion |
| --- | --- |
| linux / build (ubuntu-24.04, x64, x86_64-unknown-linux-gnu) | success |
| windows / build (x64) | success |
| macos / build (macos-15-intel, x64, x86_64-apple-darwin) | success |
| macos / build (macos-15, arm64, aarch64-apple-darwin) | success |
| linux / build (ubuntu-24.04-arm, arm64, aarch64-unknown-linux-gnu) | success |
| windows / build (arm64) | success |

## Build evidence

| Platform | Architecture | Business tests | Signing | Notarization |
| --- | --- | --- | --- | --- |
| windows | x64 | 269 tests passed on Node v24.22.3 | unsigned | not-applicable |
| windows | arm64 | 269 tests passed on Node v24.22.3 | unsigned | not-applicable |
| macos | x64 | 269 tests passed on Node v24.19.0 | self-signed | not-notarized |
| macos | arm64 | 269 tests passed on Node v24.22.3 | self-signed | not-notarized |
| linux | x64 | 269 tests passed on Node v24.22.3 | not-applicable | not-applicable |
| linux | arm64 | 269 tests passed on Node v24.22.3 | not-applicable | not-applicable |

## Every public file

| File | Bytes | SHA-256 | Result |
| --- | ---: | --- | --- |
| BUILD_PROVENANCE.sigstore.json | 15669 | `ea8e719d0b2c043a9213ee7f97f5dc3f695ba6681c40a9055c32396fbf253d4d` | passed |
| OpsDeck_0.11.0_linux_arm64_appimage.AppImage | 82037256 | `d573ee33df1dc990ada0d004f1baae93eff1be67c61928b8d8cb9b6e282dd77f` | passed |
| OpsDeck_0.11.0_linux_arm64_deb.deb | 8777498 | `5a4d941938d8b62a887b431e2f5464c0ae837db214a60c36e67b2a5e8c7966a3` | passed |
| OpsDeck_0.11.0_linux_arm64_portable.tar.gz | 8506086 | `9cb68b4385082b922c821117db02ce24eb68c129eda6e7bb0166a9d0c1cc21c3` | passed |
| OpsDeck_0.11.0_linux_arm64_rpm.rpm | 8778967 | `3465d274e166b89bdbe51ce3e2a5fa3ed8fe185a8287820c41bff27ee24b7882` | passed |
| OpsDeck_0.11.0_linux_arm64_standalone.bin | 25611504 | `a44d5e8560f27cd9b47c902550726db741ef4a7d892b62bc1ad73ffcdcafee8f` | passed |
| OpsDeck_0.11.0_linux_x64_appimage.AppImage | 83712504 | `c282782e8d11dc4819835901eb2ece6c41eb68db7b8f845ba71e70715b8e2027` | passed |
| OpsDeck_0.11.0_linux_x64_deb.deb | 8623910 | `3dd6d941d7995b0bf63bfdc0b55b2d71ca1247bd9af5fded1429a2157cf22103` | passed |
| OpsDeck_0.11.0_linux_x64_portable.tar.gz | 8419950 | `de338940975ebd622ab2c6ef74057646414672d35aebabb0ed89690246c442bf` | passed |
| OpsDeck_0.11.0_linux_x64_rpm.rpm | 8624609 | `86560025196e15b222aa4e02374db625593cc564443653dd70c91dd1a9e1ab79` | passed |
| OpsDeck_0.11.0_linux_x64_standalone.bin | 26853872 | `a883cdfc9918650903acf5bffc215c386ce405f4659e72a0ad6f0b893a207e7b` | passed |
| OpsDeck_0.11.0_macos_arm64_app.zip | 6212159 | `573f1e5ec970aab33be0e01d5b14b96fec092005c024588daa2322de7f152354` | passed |
| OpsDeck_0.11.0_macos_arm64_dmg.dmg | 6216855 | `fed6c9d0a5c86644ae8f11b115c82950afad8722eb0ee484c819958ea1869936` | passed |
| OpsDeck_0.11.0_macos_x64_app.zip | 6648798 | `138b8abf8c2301e55caf5206b75a3299d88b927af395c0a9ee61eb65ce6f75fc` | passed |
| OpsDeck_0.11.0_macos_x64_dmg.dmg | 6649837 | `4cd56a519ba198841adef1334131d7d6af05ee795c5fc66383a0c66628c11e9f` | passed |
| OpsDeck_0.11.0_windows_arm64_msi.msi | 6029312 | `cdb0728cf7be3fbd8880de4536d0049ce2d7a741a1e0e9a32112c67d9b614272` | passed |
| OpsDeck_0.11.0_windows_arm64_msix.msix | 5884670 | `c1c27dd04ccf0b97898800d58eee8184f5dce5da5314ab9793d75e5afc9b833a` | passed |
| OpsDeck_0.11.0_windows_arm64_portable.zip | 6003750 | `0ab4c3a349067e7858349ff24e0a111d11574168ac8f8731fc45ed0df7859896` | passed |
| OpsDeck_0.11.0_windows_arm64_setup.exe | 3991492 | `7135c7910924f53993cd52eb2c1e0db9204a8429b75342b4ec75a9eb826f5f93` | passed |
| OpsDeck_0.11.0_windows_arm64_standalone.exe | 14956032 | `fd8bb4406d345bc70aba3d11e716a0f39f069c44157988619363c365d62a4e70` | passed |
| OpsDeck_0.11.0_windows_x64_msi.msi | 6451200 | `0066ebd0318ec69aa2f407062bf8164a373594bd2d1aa40fbba98b28c6a5668b` | passed |
| OpsDeck_0.11.0_windows_x64_msix.msix | 6322362 | `6f1fcd577cefd0643759154c15ea4ace46399109c3f2efa35521af07e705082e` | passed |
| OpsDeck_0.11.0_windows_x64_portable.zip | 6416936 | `150343f3cf13e98a2146ce987b7a1826fb14928110a9af8f9bfea65c58ab7378` | passed |
| OpsDeck_0.11.0_windows_x64_setup.exe | 4547823 | `fa41dc0f98e8482a06268ae70324d0c5cee8b1aee6b7aed18ccc855483d6ea5d` | passed |
| OpsDeck_0.11.0_windows_x64_standalone.exe | 17604096 | `6bd30734028f371b27cc42ad0dc360c8252acec2c6ddc91d1e421e5ad44c39ce` | passed |
| RELEASE_MANIFEST.json | 24745 | `2366fdcd2f528884a2c8187ed635e701631545fe38169e06b0ad059ef44f89f5` | passed |
| RELEASE_NOTES.md | 12925 | `4348b8a7e7b1caba7ee90991cba8298be7af1428df3b47546403507ba910faa3` | passed |
| SHA256SUMS.txt | 2673 | `ca2ee69901881bca948a27c837a22142fd4d8e4d2771213d6c290925a711c43b` | passed |

Original package binaries were streamed for verification and not retained. The public Release contains the original manifest, checksums, release notes and provenance bundle. The [machine-readable verification report](release-verification/v0.11.0-preview.6.json) preserves every measured size and hash. Its timestamps describe final metadata reconciliation from an already completed streaming checkpoint, not total download duration.

Cryptographic signature verification was performed by the successful release CI. This independent public check matched all 27 signed subjects and their source/run bindings; it does not claim a second local cryptographic signature verification.
