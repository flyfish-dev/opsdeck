# OpsDeck website design QA

Date: 2026-12-11

**final result: blocked**

The live desktop homepage, download page and guide have now been captured and inspected. The selected option 1 direction is recognizable: paper background, dark ink, forest-green actions, a split hero, actual product imagery and a horizontal platform strip. One actionable P2 typography issue remains open until its deployed fix is captured again. This report does not certify the desktop application's manual workflow, mobile layout, motion or production tax integration.

## Findings

### [P2] Download-side heading leaves the final word fragment on its own line

- **Location:** `/download`, right-hand introduction, `.download-aside h2`.
- **Evidence:** `design/acceptance-2026-12-11/02-download-live.jpg`. The heading renders as “安装之前，了解当前版” followed by “本。”. This is visible in the original full viewport capture, independently of the homepage reference's different dimensions.
- **Impact:** The two-character final line makes the installation guidance look unfinished and weakens the otherwise clear text hierarchy next to the primary download action.
- **Fix:** Balance heading wrapping at the existing width; `.download-aside h2 { text-wrap: balance; }` is the scoped proposed change. Root has applied the CSS change locally, but a post-deployment screenshot has not yet been supplied for this report.
- **Acceptance:** Reopen the same Windows x64 download state at the same browser viewport, save the full screenshot, and confirm a balanced heading with no clipped or overlapping copy. Source inspection alone does not close this finding.

No P0 or P1 layout failure was observed in the three captured desktop viewport states. The P2 finding above remains open; it is not downgraded because the code change is small.

## Comparison target, viewport and saved evidence

| Field | Evidence |
| --- | --- |
| Source visual truth | `design/reference.png`, user-selected Product Design option 1 |
| Source raster | 1487 × 1058 px; generated design image, no independently known CSS viewport or density |
| Live implementation | `https://opsdeck.flyfish.group/`, `/download`, `/guide` |
| Live static source at capture | `6e00a0f6403a0c56d08bf13b9ac72ce563b6f015` |
| Browser DOM dimensions | Root's read-only live guide observation: `innerWidth = 1363`, `innerHeight = 936`, `devicePixelRatio = 1`, `documentElement.scrollWidth = 1348` |
| Browser-provided content capture | Each exact screenshot is 1348 × 926 px. Capture dimensions differ from DOM viewport dimensions; these are recorded separately. |
| State | Light theme, public unauthenticated site, fully rendered initial viewport. Download: Windows, x64, installer EXE, verified preview.6 GitHub fallback. |
| Homepage screenshot | `design/acceptance-2026-12-11/01-home-live.jpg` |
| Download screenshot | `design/acceptance-2026-12-11/02-download-live.jpg` |
| Guide screenshot | `design/acceptance-2026-12-11/03-guide-live.jpg` |
| Combined full-view evidence | `design/acceptance-2026-12-11/04-home-full-comparison.png`, 2768 × 1049 px |
| Additional full-size comparison | `design/acceptance-2026-12-11/05-home-full-comparison-vertical.png`, 1396 × 2041 px |
| Integrity and dimensions | `design/acceptance-2026-12-11/evidence.json` records SHA-256 for the unchanged live screenshot copies and all normalization details |

The combined inputs contain the entire source image and entire implementation capture. The source was proportionally resized from 1487 × 1058 to 1348 × 959 (scale 1348/1487); the live screenshot was kept at its original 1348 × 926. Neither image was cropped, stretched, retouched or replaced with generated UI. Blank comparison-canvas padding does not imply page whitespace. Both combined images were opened and inspected after writing.

The viewport and source raster differ, so this is a composition and product-quality comparison, not a claim of pixel-exact recreation at an identical viewport. The lower edge of each live image is the viewport edge, not a full-page capture. Content continuing below it is not classified as clipped layout.

Focused inspection covered the brand/navigation, hero heading and controls, screenshot frame and platform strip in the full-resolution originals and the same combined comparison input. No cropped detail artifact was needed: these visible regions are readable at the preserved native width, and keeping the complete images retains the surrounding product and release context. Fine text inside the product illustration is not treated as a website control or as evidence that the installed application has been tested.

## Five required fidelity surfaces

| Surface | Observation and classification |
| --- | --- |
| **Fonts and typography** | The implementation uses a clean sans-serif hierarchy, heavy Chinese headings, restrained body text and distinct smaller release metadata. Hero headline and subtitle each remain on one line at the captured width. The actual heading scale is more compact than the proportionally normalized reference; exact raster font identity and optical size cannot be inferred reliably from the generated source or a different browser viewport. The retained hierarchy is acceptable for the selected compact direction. The download-side orphaned “本。” is the concrete P2 issue above. The declared system-font stack includes Inter, Segoe UI, PingFang SC, Hiragino Sans GB and Microsoft YaHei; computed font availability was not measured. |
| **Spacing and layout rhythm** | The top brand/navigation divider, left hero copy, right product image and full-width three-platform strip retain option 1's composition. At this desktop width, primary actions and all six platform architecture choices are visible without overlap. The download page separates package selection from installation notes; the guide has a left section index and aligned numbered workflow rows. Different viewport/source aspect ratios prevent claims about identical fold positions. Mobile, text zoom and tablet spacing remain unmeasured. |
| **Colors and visual tokens** | The dominant live background is exactly RGB 247/248/250 (`#f7f8fa`) in all three JPEG captures. Dark ink headings, muted body text, forest-green actions and pale-green selected states match the intended palette. Thin dividers and subdued shadows avoid a glossy/plastic surface. JPEG edge samples vary, so button-edge colors are not reported as exact token measurements. Color contrast, focus appearance and semantic colors have not received a full accessibility test in this run. |
| **Image quality and asset fidelity** | The unchanged blue OpsDeck application icon, recognizable Windows/Apple/Linux marks and an actual desktop screenshot are visible. The reference's generated demo table has intentionally been replaced by a real screenshot; this follows the recorded product decision and avoids presenting invented balances as application evidence. The real screenshot has a different empty-book state and smaller internal text than the mock; its aspect ratio is preserved, with no visible stretching or transparency halo. The product image includes an older visible application version and is suitable only as an illustrative existing interface, not proof of current release acceptance. A fresh verified native screenshot is P3 follow-up polish. |
| **Copy and content** | The headline and core product description preserve the chosen direction. “个体管家” replaces the mock's concept label “纸面账本”; published version data replaces mock version text. Platform notes honestly state unsigned Windows, unnotarized macOS and the Ubuntu 24.04 build baseline instead of repeating unsupported compatibility promises from the mock. The download screen visibly says GitHub fallback and displays `v0.11.0-preview.6`; it does not claim an active accelerated mirror. Guide copy distinguishes demo books, real business facts, review and actual receipts. |

## Observed journey and interaction evidence

These exact screenshots were captured and inspected by root during the current live-browser audit, then independently reopened and reviewed for this report. Root supplied the following live interaction observations; they are not inferred from static images or replaced by unit-test results.

| Step | Page / action | Health and evidence limit |
| --- | --- | --- |
| 1 | Open the public homepage | Ready, with readable hero, genuine product screenshot, release label and platform choices. Screenshot `01-home-live.jpg`. |
| 2 | Open `/download` directly | Ready; Windows x64 installer, file name, size, GitHub fallback and SHA action are visible. Screenshot `02-download-live.jpg`; P2 heading wrap remains open. |
| 3 | Switch ARM64 ↔ x64 | Root observed corresponding URL, file name, CTA and verification command updates. No additional state screenshot was supplied; this report does not claim visual verification of both alternate states. |
| 4 | Copy hash, inspect alternatives and troubleshooting | Root observed hash-copy success plus the manual field, alternate-format menu and customer-error accordion working. Their expanded visual states are not in the supplied screenshot set. |
| 5 | Open `/guide` directly | Ready, with section index, introductory setup instructions and numbered daily workflow. Screenshot `03-guide-live.jpg` shows the beginning of the guide; lower API/support/backup sections were not independently inspected in a screenshot here. |
| 6 | Open and dismiss the product screenshot dialog | Root observed the dialog open, Escape dismissal and focus returning to its trigger. No dialog-state image was supplied for independent visual comparison. |
| 7 | Navigate product tabs with the keyboard | Root observed ArrowRight selecting 账簿, End selecting 报表 and Home selecting 合同, with matching selected state and focus. This verifies those keys in that tab set, not full-site keyboard accessibility. |
| 8 | Expand one-click-filing FAQ and follow `/guide#tax` | Root observed the FAQ's truthful API boundary and the guide link focusing the tax section. After smooth scrolling settled, the section was visible at approximately 26 CSS px from the top (`scrollY = 1003`). No persistent screenshot of this lower-section state was supplied. |

Root checked browser logs. Only browser-extension metadata errors were observed; no application console error was observed during those actions. This is a bounded observation, not a guarantee that every interaction or asynchronous state is error-free.

Root's live DOM check found no horizontal overflow: document width 1348 CSS px against `innerWidth` 1363 CSS px at this desktop viewport. That does not establish responsive behavior at untested widths.

## Comparison history

1. **2026-12-10 — blocked before comparison:** the supported local preview returned HTTP 403 / Site Unavailable. There was no valid rendered implementation evidence. Build, unit tests and preview troubleshooting were not counted as a visual comparison iteration.
2. **2026-12-11 — first valid live comparison:** the authorized public site rendered, three exact screenshots were accepted, and both combined homepage inputs were created and inspected. All five fidelity surfaces were reviewed. The earlier missing-public-page evidence blocker is resolved for these desktop captures. One P2 download-heading issue was found.
3. **Pending post-fix comparison:** root has added `text-wrap: balance` for the affected heading. A revised deployed screenshot at the same viewport must be captured, copied without modification, inspected and linked here before the P2 can close. No second pass is claimed yet.

## Open questions and test gaps

- Mobile/tablet layouts, 200% text zoom, full-page keyboard focus traversal, screen-reader semantics, general hover/focus/disabled states and reduced-motion behavior have no current visual or assistive-technology evidence in this report. The specific dialog, tab and guide-focus observations above are verified subsets only.
- The exact generated source dimensions and actual browser viewport were not matched, so the report accepts the design direction only, not pixel-exact source fidelity.
- Desktop application manual workflow screenshots remain blocked by the local-preview URL policy (`ERR_BLOCKED_BY_CLIENT`). Website screenshots cannot substitute for application workflow evidence.
- At capture time, the site used the verified preview.6 GitHub fallback. R2 synchronization and public Cloudflare cache HIT verification were still pending. This is a download-delivery acceptance limit, distinct from the visual finding.
- Production tax-provider onboarding has not been completed. The guide's presence and client-side interaction tests do not establish successful production filing or payment.

## Implementation checklist

1. Deploy the scoped heading-wrap fix and capture the same download state again.
2. Compare the post-fix screenshot, record the full evidence path, and close P2 only if the visible wrapping is corrected.
3. Preserve option 1, official branding, truthful release state and real product imagery while completing publication.
4. Keep mobile, application manual workflow and accelerated-download acceptance limits explicit until supported evidence exists.

## Follow-up polish

- **P3:** After the next native Windows acceptance capture is available, replace the older empty-book illustration with a current, clearly labeled demonstration screenshot. Keep the original aspect ratio and do not fabricate financial activity.

**final result: blocked** — the identified P2 heading fix has not yet been verified in a new live screenshot.
