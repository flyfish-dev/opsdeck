# OpsDeck website design QA

Date: 2026-12-10

**final result: blocked**

The selected Product Design option 1 has been implemented. This report does
not certify visual fidelity: the environment's supported cloud browser cannot
currently reach the running local preview, and the approved Cloudflare domain
has not yet been verified as deployed. Code review, DOM tests and a production
build are recorded separately from browser-rendered evidence.

## Comparison target and evidence

| Field | Value |
| --- | --- |
| Source visual truth | `design/reference.png`, user-selected option 1 |
| Source pixels | 1487 × 1058 |
| Intended desktop comparison | 1487 × 1058 CSS px, device scale factor 1, light theme, `/`, initial ready state |
| Additional intended viewports | 1280 × 900 desktop, 820 × 1180 tablet, 390 × 844 mobile |
| Intended implementation URL | `https://opsdeck.flyfish.group/` |
| Local implementation attempted | `http://terminal.local:4173/` |
| Browser-rendered implementation screenshot | Unavailable: preview returns HTTP 403 / Site Unavailable |
| Implementation pixels / density normalization | Not measured; no valid implementation capture exists |
| Full-view comparison input | Not created; requires source and real rendered capture together |
| Focused comparison input | Not created; hero typography, product screenshot, platform strip and download controls must be compared after access is available |

The local server was started and repaired to use Vite middleware mode after a
host interface enumeration failure. One browser retry after that repair still
returned Site Unavailable. Browser issue
`f2b572a6-5e38-4651-bb93-fb4c3adc3dc6` records the observed access failure.
No alternate browser automation or fabricated screenshots were used.

## Findings

- **[P1 / acceptance blocker] Rendered design evidence is unavailable.**
  Location: homepage, download page and guide. Evidence: the supported browser
  received the preview gateway's HTTP 403 page rather than OpsDeck. Impact:
  layout, overflow, typography, native focus behavior and responsive quality
  cannot be accepted from source inspection alone. Fix: finish deployment to
  the authorized domain, capture actual pages through the supported browser,
  and compare the source and implementation in one combined input.

No visual mismatch findings are invented from code or from the access-error
page. The following checks remain open:

| Required fidelity surface | Current evidence and remaining acceptance |
| --- | --- |
| Fonts and typography | System font fallbacks and explicit type scale implemented; real Chinese font rendering, wrapping, optical weight and text zoom remain unverified. |
| Spacing and layout rhythm | Split hero, horizontal platform strip and responsive breakpoints implemented; composition, section rhythm, control clipping and viewport overflow remain unverified. |
| Colors and tokens | Paper, ink and forest-green design tokens implemented; visible balance and contrast require rendered comparison. |
| Image quality and assets | Original OpsDeck application icons, actual 1920 × 1080 desktop capture and licensed Font Awesome brand icons are used. Real crop, sharpness, sizing and focused icon comparison remain unverified. |
| Copy and content | Reviewed against actual source and release evidence. Unsupported minimum-OS and tax-automation promises from the mock are intentionally replaced with accurate capability and distribution notes. Rendered text density and truncation remain unverified. |

## Implementation and interaction verification

The independent DOM regression suite contains 24 tests. Together with the
download Worker and protected template checks, `npm test` passed 46 tests (18 Worker, 24 DOM, 4 protected template).
These tests cover real release catalog validation, all 24 package selections,
SHA-256 values, source fallback races, refresh behavior, hash/history
navigation, tab key handling, accessible dialog naming and clipboard failure.
The production website build also passed from a clean state with no existing `dist` directory. The download loader retains the numerically newest verified release across both response orders and refreshes; equal tags prefer the edge source. These are not browser visual tests.

Native browser interactions still to verify:

- Navigation between product, download and guide; direct guide anchors and
  history navigation.
- OS, architecture and alternate-format selection; actual browser download,
  GitHub fallback, SHA copy and manual copy behavior.
- Product tabs by pointer and keyboard; screenshot dialog open, close and
  Escape; visible focus and logical tab order.
- Mobile overflow, touch targets, 200% text zoom and reduced-motion behavior.
- Console errors and network failures during all primary flows.

Console errors checked in a rendered OpsDeck page: **not yet available**.

## Deployment evidence

The actual deployment workflow [48525736407](https://github.com/flyfish-dev/opsdeck/actions/runs/48525736407) passed public preview.6 preparation, build, the then-current 36 Node tests, 42 Python tests, actual workerd/R2 acceptance, Wrangler dry-run and retention of the 19-file artifact. Its final deployment step stopped before any Cloudflare write because `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` were absent. The later download-version selection changes pass 46 local tests and are submitted for another CI run. Neither missing authorization nor successful offline checks count as a visual comparison.

## Comparison history

No valid visual comparison iteration has run. Preview troubleshooting and
successful builds are not counted as design-QA iterations. The selected
reference has not been replaced or reinterpreted as a different design.

## Implementation checklist

1. Complete authorized Cloudflare deployment and verify its source commit.
2. Capture matched desktop and mobile implementation states.
3. Create combined full-view and focused comparison evidence.
4. Check every required fidelity surface and primary browser interaction.
5. Fix all observed P0/P1/P2 issues, recapture the same states, and record
   post-fix comparisons before changing the final result to `passed`.

## Follow-up polish

None classified before actual rendered evidence is available.
