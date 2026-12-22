# Security model

This document records the deliberate security choices in Thanos Wallet so future
contributors don't undo them. For incident-response procedures see
`ops/backups/RUNBOOK.md`; for observability + alert routing see `OBSERVABILITY.md`.
The latest review and its open items: `docs/audit/2026-09-27/HARDENING-AUDIT.md`.

---

## Vault — what protects the user's seed

- **Encryption-at-rest**: AES-256-GCM with a fresh random 96-bit IV and a
  random 128-bit salt per vault. The KDF and its parameters are stored with
  each vault, so every vault opens with exactly what it was made with.
- **Key derivation and storage, per client:**

  | Client | KDF for new vaults | Vault stored in | Key while unlocked |
  |---|---|---|---|
  | Web (`apps/web/lib/vault.ts`) | PBKDF2-SHA256, 600,000 iterations (older Argon2id vaults still open) | `localStorage` | `sessionStorage`, so a reload doesn't re-prompt (see *Known limits*) |
  | Extension (`apps/extension/src/lib/vault.ts`) | PBKDF2-SHA256, 600,000 iterations | extension-origin `localStorage` | `chrome.storage.session` (RAM-backed, gone when the browser closes) for the chosen session length |
  | Desktop (`apps/desktop/src/renderer/vault.ts`) | Argon2id, t=3, m=64 MiB, p=4 | renderer `localStorage`, mirrored to the OS keychain | `sessionStorage` (memory; Electron doesn't restore sessions) |
  | Mobile (`apps/mobile/lib/vault.ts`) | PBKDF2-SHA256 calibrated per device to ~0.6 s, 10,000–600,000 iterations | `expo-secure-store` (Keychain / Keystore) | module memory |

- **New passwords** must be 8+ characters and not a common or patterned
  password (sdk-core `passwordProblem`, mobile twin `lib/password-strength.ts`):
  common passwords with l33t swaps or digits tacked on, keyboard / alphabet
  runs, too few distinct characters, short numbers-only. Checked only where a
  password is *set* (create, import, change) — never where an existing one is
  typed, so older weak passwords keep unlocking.
- **Auto-lock**: sdk-core `startIdleLock` locks web, desktop and mobile after
  15 min without input by default (1 / 5 / 15 / 60 min, or "Never" — labelled
  not recommended). Idle time is measured from timestamps, so a throttled tab
  or a machine that slept still locks on time, and a reload after the timeout
  asks for the password. The extension locks after its session length (15 min
  / 1 h / 4 h / until the browser closes), including a popup left open.
- **Mnemonic never leaves the device.** No client ever serializes the seed or
  the derived private key into an API call.

### Known limits

- **The seed is in UI memory while unlocked.** Every client decrypts the
  vault in its UI thread / renderer and keeps the mnemonic there; the
  signing workers and processes are copies, not boundaries
  (`docs/SIGNING-ISOLATION.md`, audit H-1). Script running in the wallet UI
  can read it — which is why the CSPs below matter.
- **Web session key.** The raw AES key in `sessionStorage` lets a reload skip
  the password, but Chrome writes session storage to disk for session
  restore, next to the vault. The alternatives: a non-extractable key in
  IndexedDB (also on disk, and still usable by any script on the origin), or
  asking for the password on every reload (audit H-2 — a product decision).
- **Mobile:** the PBKDF2 floor is low for a JS KDF and the vault's keychain
  class travels in encrypted backups (M-1); biometric unlock is a UI gate,
  not bound to the key (M-3).

## Signing — what the user sees before anything is signed

- **Decoded requests.** sdk-core `reviewSigningRequest` (twins:
  `apps/mobile/lib/sign-review.ts`, `apps/desktop/src/main/sign-review.ts`)
  decodes what a dApp asks to sign on every client's approval sheets —
  EIP-2612 / DAI permits, Permit2, Seaport orders, approve /
  `setApprovalForAll` / transfers — and checks the signature's or
  transaction's chain and account against the wallet's. A **block** verdict
  (wrong chain, wrong account, known scam address, a Seaport order that pays
  the signer nothing, malformed typed data) offers Reject only.
- **One request at a time.** A new request never replaces the one on screen:
  WalletConnect requests queue; an in-page request made while one is waiting
  gets `-32002`.
- **Web WalletConnect signs only after an explicit approval** — every
  `personal_sign`, typed-data and transaction request goes through the
  confirm sheet (`apps/web/lib/wc-requests.ts`).
- **`eth_sign`** is mapped to EIP-191 `personal_sign` everywhere; no
  raw-hash signing.
- **Quantt challenges** are validated before signing (sdk-core
  `quantt/challenge.ts`): the Quantts.ai domain, no approval / order types,
  every address the wallet's own.

## Logging — what we never write

- **Sentry, web and mobile** (`apps/web/sentry.{client,server,edge}.config.ts`,
  `apps/mobile/lib/sentry.ts`): every event and transaction goes through
  sdk-core `scrubOrDropEvent` (`security/telemetry-scrub.ts`). Fields whose
  name matches

  ```
  /(mnemonic|phrase|seed|password|passphrase|private[_-]?key|secret|vault|session[_-]?key|token|authorization|cookie)/i
  ```

  are replaced whole, and every string is scanned: runs of 8+ BIP-39 words,
  lone 32-byte hex strings (private keys, WalletConnect symKeys — tx hashes
  go too), and xprv / WIF / Solana-secret-length base58 are cut. An event
  that can't be scrubbed is dropped, never sent as is.
- **Services** (`services/{api,worker,indexer}/src/lib/sentry.ts`,
  `services/api/src/lib/log.ts`): a recursive field-name scrub on Sentry
  events and breadcrumbs, and Pino's `redact` list on log lines.

This is defence-in-depth — the wallet code never logs these in the first
place, but a third-party dependency could surface one in an error message or
a stack trace, so we intercept at the sink.

## Token storage — refresh + access tokens

**Current model** (deliberate, not an oversight):

- **Access token** (15-min JWT, HS256). Stored client-side via the platform's
  storage adapter (`localStorage` on web, `AsyncStorage` on mobile, etc.) and
  sent as `Authorization: Bearer <token>` on every request. Never accepted from
  a cookie. `requireAuth` also checks the token's session on every request
  (`services/api/src/lib/sessions.ts`), so logout or revoking a session cuts
  its access tokens off at once.
- **Refresh token** (30-day, random opaque string). Stored alongside the access
  token. Sent in the JSON body of `POST /auth/refresh`. Rotated on every use
  with a compare-and-swap on the presented token, so a stolen refresh token
  gets invalidated the moment the legitimate client refreshes, and two
  concurrent refreshes can't both succeed.
- **Refresh tokens are hashed in the database** (SHA-256 — appropriate here
  because refresh tokens are 48 random bytes, not low-entropy passwords;
  a slow KDF adds nothing against a 384-bit search space).
  A database leak therefore doesn't yield usable refresh tokens.

**Why not httpOnly cookies for refresh?** The wallet has four clients —
web, extension, desktop, mobile. Cookies are a web-only primitive; the other
three already use a unified storage adapter (`@thanos/api-client`'s
`StorageAdapter`). Adding a cookie path for web-only would split the surface,
require CORS + SameSite ceremony for cross-domain hosting, and gain nothing
the existing hardening doesn't already provide:

| Risk                          | Mitigation                                                |
| ----------------------------- | --------------------------------------------------------- |
| XSS exfiltrates tokens        | Nonce CSP on the wallet — no inline or injected script (`apps/web/lib/csp.js`, `middleware.ts`) |
| Token theft yields long access | Refresh rotates every use; access is 15 min and dies with its session |
| DB leak yields refresh tokens | Refresh tokens hashed SHA-256 server-side (high-entropy)  |
| Brute-force login             | `services/api/src/middleware/rate-limit.ts` (10 / 15 min) |
| Audit gap                     | `logAuthEvent()` writes every login / refresh / failure   |

If the project ever drops three of the four clients and goes web-only,
revisit this — cookies become a strict upgrade in that world.

## CSP — what scripts can do

- **Web wallet (`/app/*`)**: `apps/web/middleware.ts` sends a fresh nonce
  policy with every page — `script-src 'self' 'nonce-…' 'strict-dynamic'
  'wasm-unsafe-eval'`, no `'unsafe-inline'`, no `'unsafe-eval'` — and `/app`
  is rendered per request so Next stamps the nonce on its own scripts.
  Injected markup (an event-handler attribute, a `<script>` in the HTML)
  does not run. `apps/web/e2e/csp.spec.ts` enforces this.
- **Web public pages** (landing, docs, legal) are pre-rendered and
  shared-cached, so they can't carry a per-request nonce and keep
  `'unsafe-inline'`. They hold no keys, and links into the wallet are full
  page loads, so the wallet never runs under that policy.
- **One allow-list** for both: `apps/web/lib/csp.js`. Adding an upstream
  (RPC, bridge, API)? Add it to `connect-src` there — `lib/csp.test.ts`
  fails if a configured chain RPC isn't reachable.
- **Desktop**: the production renderer carries a meta CSP
  (`apps/desktop/vite.config.ts`): `script-src 'self' 'wasm-unsafe-eval'`.
  The in-app dApp browser is a separate, sandboxed view.
- **Extension**: MV3 `extension_pages` CSP (`apps/extension/wxt.config.ts`):
  `script-src 'self' 'wasm-unsafe-eval'`.

The bundles don't use `eval()` or `new Function()` in any production path
(the only such sites are guarded fallbacks); WebAssembly modules
(`tiny-secp256k1`, `hash-wasm`) load via `'wasm-unsafe-eval'`, the narrowest
permission that lets them run. If you add a new dependency and the CSP
starts blocking it, the right fix is usually to swap the dependency, not to
relax the CSP.

## Phishing — recipients, signing requests, sites

- **Send, on every client**: sdk-core `checkRecipient()` refuses the zero
  address and addresses on the scam list. The Send screens warn as the
  address is typed and refuse at submit — after resolving `name.litho` /
  `litho1…`, so a name can't hide a bad address.
- **Signing requests**: `reviewSigningRequest` blocks any request that
  involves a scam-list address (see *Signing* above).
- **Sites (web WalletConnect)**: `classifyOrigin()`
  (`apps/web/lib/phishing.ts`, an eth-phishing-detect subset) flags dApp
  origins: connecting to a flagged one needs an explicit acknowledgement,
  and a signing request from a critical one offers Reject only. (sdk-core's
  `inspectWebsite()` is not wired into any client.)

The scam list is `SCAM_ADDRESSES` in
`packages/sdk-core/src/security/sign-review.ts`. To add or remove an entry:

1. Edit it there **and** in the twins `apps/mobile/lib/sign-review.ts` and
   `apps/desktop/src/main/sign-review.ts` (kept identical below their
   headers; `packages/sdk-core/src/__tests__/sign-review.test.ts` runs its
   suite against all three).
2. Add a test pinning the verdict for the new entry.
3. Commit with a `security(phishing):` prefix so the change is greppable in
   the changelog.

The process is intentionally code-review-gated rather than
backend-administered — a malicious push to the API could otherwise quietly
add an allowlisted scam address. Keeping the list in versioned source code
puts every change through the PR security review.

A future expansion is to pull from a community-maintained feed (e.g.
EthScamDB) and merge at runtime — open question whether the latency hit and
the cross-feed conflict policy is worth it. Until then, manual + reviewed.

## Clipboard

Copying a recovery phrase or private key wipes the clipboard 60 s later
(desktop: from the main process, only if it still holds the secret, and on
quit; web / extension: sdk-core `copySecretToClipboard`; mobile:
`lib/secret-clipboard.ts`).

## Hardware-wallet device permissions

`apps/desktop/src/main/index.ts` restricts HID / USB device access via
`setDevicePermissionHandler` and `select-hid-device` to:

- Ledger USB vendor ID: `0x2c97`
- Trezor USB vendor IDs: `0x534c`, `0x1209`

Any other USB device asking for HID access is silently denied. This prevents
a malicious page from prompting the user to share a different USB device
(e.g. a keyboard) and harvesting keystrokes. The desktop dApp browser's
session denies every device, and the extension requests no HID access.

## Accepted-risk dependencies

`pnpm audit --audit-level=high --prod` runs on every PR and **fails the
build** on any high+ advisory not listed in `pnpm.auditConfig.ignoreGhsas`
(root `package.json`). Most high-severity transitive advisories are patched
via the `pnpm.overrides` block (axios, protobufjs, tar,
`@babel/plugin-transform-modules-systemjs`, etc.). The following are
**unfixable upstream** or unreachable, and the wallet team has accepted the
residual risk after review:

### `bigint-buffer ≤1.1.5` — buffer overflow in `toBigIntLE()` ([GHSA-3gc7-fjrx-p6mg](https://github.com/advisories/GHSA-3gc7-fjrx-p6mg))

- **No patch published.** Latest version on npm is 1.1.5; the maintainer
  has not released a fix. The override `bigint-buffer: ">=1.1.5"` is
  already at the latest available.
- **Where it's used:** transitively via `@solana/spl-token →
  @solana/buffer-layout-utils → bigint-buffer`. The Solana SPL-token
  client decodes account-data buffers returned by the Solana RPC.
- **Exploit surface:** an attacker would need to control the RPC
  response the wallet receives. The Solana RPCs are fixed HTTPS endpoints
  (`solana-rpc.publicnode.com`, falling back to `api.mainnet-beta.solana.com`);
  a successful exploit requires a TLS-level MITM against them.
- **Mitigation:** none beyond the existing HTTPS + endpoint pinning.
  Watch the [advisory page](https://github.com/advisories/GHSA-3gc7-fjrx-p6mg)
  for a future patch; when one ships, bump the override + drop this entry.

### `image-size ≤2.0.2` — parser infinite loops ([GHSA-w3rx-r6r6-pgpr](https://github.com/advisories/GHSA-w3rx-r6r6-pgpr), [GHSA-5p2g-fcmc-qvqq](https://github.com/advisories/GHSA-5p2g-fcmc-qvqq))

- **Where it's used:** only by Metro, the React Native bundler (pulled in
  through WalletConnect's optional React Native peers), which reads the
  project's own image assets at build time.
- **Exploit surface:** a denial of service needs a crafted ICNS / JXL / HEIF
  file in the repository's own assets. No client parses untrusted images
  with it.

`node-forge ≤1.4.0` ([GHSA-86w9-cpqp-85rv](https://github.com/advisories/GHSA-86w9-cpqp-85rv))
is no longer in this list: a `1.4.1` fix has since been published upstream,
and the override `node-forge@<=1.4.0: ^1.4.1` now pins to it directly.

### `braces ≤3.0.3` — stack-exhaustion denial of service through deeply nested patterns ([GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm))

- **No patch published** (the advisory lists no fixed version; 3.0.3 is the
  latest on npm).
- **Where it's used:** only by developer tooling, through `micromatch` —
  `@expo/cli`, Metro, the React Native Babel preset / codegen and
  `jscodeshift`. They reach the production tree as optional Expo / React
  Native peers of `@trezor/connect-web` and WalletConnect
  (`@react-native-async-storage/async-storage → react-native`). The backend
  services (`api`, `indexer`, `worker`) have no path to it.
- **Exploit surface:** none in shipped code. No workspace source imports
  `braces`, `micromatch`, `fast-glob` or `globby`, and the built web app,
  extension and desktop bundles contain none of it (checked 2026-10-04). The
  patterns these tools expand are the repository's own build globs, never
  user input.
- **Mitigation:** none needed beyond keeping it out of runtime code. When a
  patched braces ships, add an override and drop this entry.

### `plist <5.0.1` — uncontrolled recursion in the binary property-list parser ([GHSA-rwwr-mcmf-whxp](https://github.com/advisories/GHSA-rwwr-mcmf-whxp))

Published 2026-12-21, accepted 2026-12-22 after it turned main's audit red.
CWE-674, CVSS 7.5 (`AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H`) — availability
only: a binary plist nested deeply enough exhausts the parser's stack. No
confidentiality or integrity impact. Resolved version here is 3.1.1.

- **Fixed only in plist 5.0.1**, two majors past every consumer's declared
  range. `simple-plist@1.3.1` asks for `plist: ^3.0.5`, and it is the only
  thing `xcode@3.0.1` — and so `@expo/config-plugins@9.0.17` — resolves.
  There is no 3.x backport: npm's `plist` goes 3.1.1 → 4.0.0, and the
  patch landed in 5.0.1 (6.0.1 is latest). An override to `>=5.0.1` would
  force all 826 paths two majors up, onto the code that writes `Info.plist`
  during the Expo iOS prebuild — which neither CI nor the test suite
  exercises, and which this repo cannot verify without a macOS build.
  Revisit when `simple-plist` widens its range.
- **Where it's used:** iOS build tooling, on every audited path —
  `@expo/cli` → `@expo/config(-plugins)` → `xcode` → `simple-plist` →
  `plist`, reached as an optional Expo peer of `@trezor/connect-web` →
  `@trezor/env-utils` → `expo-constants` from `packages/sdk-core`,
  `packages/multisig` and `apps/desktop`. (`apps/mobile` depends on `expo`
  directly, but it sits outside the pnpm workspace, so this gate never
  resolves it.)
- **Exploit surface:** none in shipped code. No workspace source imports
  `plist` or `simple-plist` (checked 2026-12-22), and Metro does not bundle
  `@expo/cli` into the app — the wallet has no code path that parses a
  property list at all, let alone one an attacker supplies. The plists
  these tools read are the repository's own project files, at build time,
  on a build machine.
- **Mitigation:** none needed beyond keeping it out of runtime code. Drop
  this entry if a `plist@3.x` backport ships or the consumers move up.

### `zod` 3.25.76 — memory exhaustion in v4's array decoder ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5))

- **Why the override pattern doesn't apply:** `services/api` and
  `services/worker` depend directly on `zod@^3.23.8` (resolved: 3.25.76) for
  their own request-validation schemas — a path-scoped override can't touch
  a direct dependency's own resolution, and a blanket `zod: ^4.6.6` override
  would force a breaking v3→v4 migration onto two live backend services to
  silence a finding that doesn't apply to them (see below). The one
  transitive instance that *was* genuinely exposed — `apps/web`'s
  `@reown/walletkit → … → ox → abitype → zod@4.4.2` chain — is already fixed
  via the path-scoped `abitype>zod: ^4.6.6` override above.
- **Why 3.25.76 isn't actually vulnerable here:** the advisory's vulnerable
  code (`$ZodArray` / `handleArrayResult`) lives only in zod's v4 internals.
  zod 3.25.76 is a transitional release that bundles both: the classic v3
  API (default export) and a preview of v4 (reachable only via the
  `zod/v4` subpath). Confirmed via the package's own
  `src/index.ts`:
  ```ts
  import * as z from "./v3/external.js";
  export * from "./v3/external.js";
  export { z };
  export default z;
  ```
  The default/classic import — what `import { z } from 'zod'` resolves to,
  and the only way either service imports it — routes to `./v3/external.js`,
  never touching the vulnerable v4 code. `grep -rln "zod/v4" services/`
  confirms neither service ever opts into that subpath.
- **Mitigation:** none needed; the vulnerable code path is unreachable
  through this codebase's usage. Re-check this entry if either service ever
  migrates to zod v4 or imports the `zod/v4` subpath.

### `tar <8.0.0` — archive-extraction advisories (21, accepted 2026-12-03 / 2026-12-05 / 2026-12-10)

[GHSA-25mm-r35j-6hgm](https://github.com/advisories/GHSA-25mm-r35j-6hgm),
[GHSA-mhqm-9wj8-w7r4](https://github.com/advisories/GHSA-mhqm-9wj8-w7r4),
[GHSA-jmj2-9c5q-vw73](https://github.com/advisories/GHSA-jmj2-9c5q-vw73),
[GHSA-hqgx-p3r3-2cfg](https://github.com/advisories/GHSA-hqgx-p3r3-2cfg),
[GHSA-gvrf-jx37-rjv5](https://github.com/advisories/GHSA-gvrf-jx37-rjv5),
[GHSA-6wwr-g865-f46r](https://github.com/advisories/GHSA-6wwr-g865-f46r),
[GHSA-4pf9-5fpx-xmr6](https://github.com/advisories/GHSA-4pf9-5fpx-xmr6),
[GHSA-3wwj-8j6r-q339](https://github.com/advisories/GHSA-3wwj-8j6r-q339),
[GHSA-98v3-7xjr-fg83](https://github.com/advisories/GHSA-98v3-7xjr-fg83),
[GHSA-wpwg-r92p-fjjh](https://github.com/advisories/GHSA-wpwg-r92p-fjjh),
[GHSA-rgjp-p5j7-w36x](https://github.com/advisories/GHSA-rgjp-p5j7-w36x),
[GHSA-qv2w-fc3h-pm27](https://github.com/advisories/GHSA-qv2w-fc3h-pm27),
[GHSA-mpg7-vg3p-wc3m](https://github.com/advisories/GHSA-mpg7-vg3p-wc3m),
[GHSA-ffhw-4r4q-5cwv](https://github.com/advisories/GHSA-ffhw-4r4q-5cwv),
[GHSA-7c32-79xj-j3jp](https://github.com/advisories/GHSA-7c32-79xj-j3jp),
[GHSA-72fp-85cc-g945](https://github.com/advisories/GHSA-72fp-85cc-g945),
[GHSA-xm6h-2993-3ch9](https://github.com/advisories/GHSA-xm6h-2993-3ch9),
[GHSA-9hmx-4f52-v64x](https://github.com/advisories/GHSA-9hmx-4f52-v64x),
[GHSA-9239-v992-p74f](https://github.com/advisories/GHSA-9239-v992-p74f),
[GHSA-5qxq-cgm8-6j7r](https://github.com/advisories/GHSA-5qxq-cgm8-6j7r),
[GHSA-343g-5v7x-x325](https://github.com/advisories/GHSA-343g-5v7x-x325)

GHSA-9239-v992-p74f (published 2026-12-05, added the same day) is a memory
denial of service: tar's `maxDecompressionRatio` guard runs after zlib has
already inflated a chunk, so a crafted 65 KB archive passed to `tar.x()` /
`tar.t()` can exhaust memory. Same consumers, same reasoning as the rest.

GHSA-5qxq-cgm8-6j7r and GHSA-343g-5v7x-x325 (added 2026-12-10, after they
turned main's audit red) are one pair: a deep or uncapped symlink `linkpath`
makes `getDirs` quadratic during async path reservation, so extracting a
crafted archive exhausts the heap in a way the caller cannot catch
(CWE-400/407, both unscored). Denial of service on a build machine, same
consumers and same reasoning again — and like the rest, fixed only in tar 8.

- **Fixed only in tar 8.** The `tar` override is at `^7.5.24`, which clears
  the one advisory with a 7.x fix (GHSA-ph3c-p786-j4rp). Every consumer
  declares `tar@^6`; the override already lifts them a major, and forcing
  tar 8 would push them two majors past their range — onto the Expo/EAS
  mobile build and electron-builder packaging, which CI does not exercise.
  Checked again on 2026-12-10: `node-gyp@13.2.0` now declares `tar@^8.0.2`,
  but `@mapbox/node-pre-gyp@2.0.3` still declares `^7.4.0` and
  `app-builder-lib@26.18.0` `^7.5.7`, so the trigger below is only partly
  met. tar 8 also sets `engines.node >= 22`, and the mobile workflows
  (`mobile-apk`, `mobile-build`, `mobile-release`, `ios-local-build`) run on
  Node 20.
- **Where it's used:** extraction tooling only.
  - 126 of the 127 audit paths: `@trezor/connect` → `@trezor/env-utils` →
    (optional peer) `expo-constants` → `expo` → `@expo/cli` (directly and via
    `cacache`). That is the Expo command-line tool, resolved into the web,
    extension, desktop and sdk packages only to satisfy an optional peer.
  - 1 path: `services/api` → `argon2` → `@mapbox/node-pre-gyp`, which
    untars argon2's own prebuilt binary while the API image is built.
  - Outside `--prod`: `app-builder-lib`, `@electron/rebuild`, `node-gyp`
    and `giget` (desktop packaging and the extension's build tool).
- **Exploit surface:** none at runtime. No workspace source imports `tar`,
  and nothing a user runs extracts an archive with it; the advisories need
  a crafted archive fed to `tar.x()` on a build machine.
- **Mitigation:** drop these entries once `@expo/cli`, `cacache`,
  `node-pre-gyp` and `app-builder-lib` accept tar 8, or once the optional
  Expo peer stops resolving into the browser and desktop trees.

## Release & deploy hygiene (O-08)

- **SSH host-key verification (deploy.yml / deploy-staging.yml).** Both
  workflows used to run `ssh-keyscan` fresh on every deploy with nothing to
  check it against — trust-on-first-use on every single run, not just the
  first one, so a MITM positioned on any one deploy's network path could
  hand the runner a forged host key with the runner never noticing. Fixed:
  both now prefer a pinned `VPS_SSH_HOST_KEY` / `STAGING_SSH_HOST_KEY`
  secret (a known_hosts line, obtained once through a channel other than
  the SSH connection itself) and only fall back to `ssh-keyscan` — with an
  explicit `::warning::` — while that secret isn't set yet. Set the secret
  to close the gap entirely; see the comment at the top of each workflow.
- **GitHub Actions pinned by tag, not commit SHA.** Every `uses:` across
  `.github/workflows/*.yml` named a mutable tag (`@v4`, `@v2`, …) — the tag
  can be moved to point at different code by the action's maintainer (or
  anyone who compromises that maintainer's account) without this repo's
  review ever seeing it, and the next run just picks it up. All of them now
  pin the resolved commit SHA with the tag kept as a trailing comment
  (`actions/checkout@11d5960a… # v4`) for readability — update the SHA
  deliberately when bumping, not silently on every run.
- **macOS notarization (`electron-builder.yml`'s `mac.notarize: false`).**
  The comment above it claimed CI "sets it to true via env vars when
  APPLE_ID / … are configured" — that was never true. electron-builder only
  auto-notarizes when `notarize` is left *unset*; a literal `false` in the
  config forces it off regardless of what credentials the environment
  carries. Every macOS build this project ever shipped with all five
  signing secrets configured would have been Developer-ID-signed but never
  notarized — Gatekeeper still blocks a signed-but-unnotarized app on a
  fresh machine ("Apple could not verify ... is free of malware"), training
  users to right-click-Open past a warning that exists specifically to
  catch a tampered build. Fixed: `desktop-macos.yml` and `release.yml`'s
  macOS build steps now pass `-c.mac.notarize=true` on the electron-builder
  CLI explicitly, but only when `APPLE_ID` is actually present — an
  unsigned or signed-only build still skips it, same as before.
- **Linux AppImage updates verified by hash only.** Unlike the Windows/
  macOS targets, there is no OS-level code-signing framework for AppImage —
  electron-updater's own auto-update channel checks nothing beyond a
  sha512 hash shipped in the same GitHub Release as the binary it hashes,
  which proves nothing if that release itself were ever compromised (it
  only catches corruption or a mismatched download). This is an upstream
  electron-updater limitation, not something this repo's config can change
  for the *auto-update* path. What's in this repo's control:
  `release.yml` now GPG-signs the AppImage (`*.AppImage.sig`) when
  `RELEASE_GPG_PRIVATE_KEY` is configured, giving a user who verifies
  manually (`gpg --verify`) a check independent of the release's own hash.
  It does not and cannot make electron-updater itself check that signature
  during an in-app auto-update — document this limitation rather than
  imply otherwise. See SIGNING.md's Linux section.
- **Unreferenced duplicate vendor tarball.** `thanos-update/
  litho-multx-sdk-0.2.0.tgz` sat at the repo root, matched by no build,
  install, or doc reference anywhere in the tree (`vendor/` and
  `apps/mobile/vendor/` hold the copies actually used, both verified
  identical to each other). Worse than just dead weight: its hash differed
  from the real `vendor/` copy under the identical package name and
  version — `package.json` inside it declared `ethers` as a peer dependency
  only, where the real build's copy pins `"dependencies": { "ethers":
  "5.8.0" }` to match the root `pnpm.overrides` entry for this exact
  package. Removed the whole `thanos-update/` directory (the guide it also
  held a copy of already lives properly at
  `docs/integrations/MULTX_SDK_GUIDE.md`).

## Secrets, CI and the deployed environment

- `.env` is in `.gitignore`. Only `.env.example` is committed.
- `gitleaks-action@v2` runs on every PR (`.github/workflows/ci.yml`). Its
  allowlist (`.gitleaks.toml`) keeps one burned reviewer key only because it
  remains in git history — never fund that address.
- Every workflow installs with `pnpm install --frozen-lockfile`, so what
  ships is what the lockfile (and the SBOM) says.
- Production secrets (Sentry DSN, JWT secret, Slack webhook, PagerDuty key,
  database and Redis passwords) live in `/var/www/thanos-wallet/.env` on the
  VPS, root-only readable, never in git. The production compose overlay
  refuses to start without `POSTGRES_PASSWORD` / `REDIS_PASSWORD` instead of
  falling back to the dev defaults.

## Incident response

See `ops/backups/RUNBOOK.md` for the on-call playbook (DB restore, PITR,
cross-region failover). Sentry + Pino + Prometheus alerts wake the on-call
owner; the runbook is the source of truth for what to do next.

---

If you're about to weaken any of the above (relax CSP, log a redacted field
in the clear, accept a token from a cookie, etc.) — open an issue first and
get sign-off. Most security regressions in the field are well-intentioned
"temporary" debug paths that never get reverted.
