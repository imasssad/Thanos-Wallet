# Thanos Wallet Release Configs

## Browser extension
- Chrome and Brave use the same Chromium MV3 output.
- Safari uses `xcrun safari-web-extension-converter .output/chrome-mv3`.
- Provision signing secrets in browser stores before publishing.

## Mobile
- Expo EAS production builds are configured in `apps/mobile/eas.json`.
- Fastlane wrappers are provided in `apps/mobile/fastlane`.

### iOS build image and the April 2027 SDK deadline

`build.production.ios.image` is `latest` rather than a pinned
`macos-…-xcode-…`. The pin it replaced (`macos-tahoe-26.5-xcode-26.6`)
was not a considered choice — it was whatever was current when
`eas.json` was first written, and no build ever needed that exact
version. Both Android profiles already use `latest`.

Why it moved: build 148 (version 2.0.19, uploaded 2026-12-31) drew
**ITMS-90725** from App Store Connect. The upload itself succeeded —
this is a warning, not a rejection — but it states that from **April
2027** a binary must be built with the **iOS 27 SDK (Xcode 27)** to be
uploaded or submitted at all. `latest` tracks forward, so the warning
does not return every Xcode cycle.

**What this does not yet prove.** Whether Expo SDK 53 / React Native
0.79.6 actually compiles under Xcode 27 is unknown, and only a build can
answer it — a toolchain that new against a React Native this old is
exactly where compile breaks show up. If the next iOS build fails on the
toolchain rather than on our code, the fix is an **Expo SDK upgrade**,
not this line: re-pin to `macos-tahoe-26.5-xcode-26.6`, which is known
good, and schedule the upgrade. There are roughly 15 months to do it.

The exact image name EAS assigns to Xcode 27 is not published in any npm
package — it resolves server-side — so it can only be read from the EAS
docs or the build dashboard.

#### The upgrade behind it, measured 2026-12-31

The app is on **Expo SDK 53 / React Native 0.79.6**. Current stable is
SDK 58; SDK 59 is `next`:

| Expo SDK | React Native | note |
|----------|--------------|------|
| 53 | 0.79.6 | where the app is today |
| 54 | 0.81.5 | |
| 55 | — | |
| 56 | 0.85.3 | |
| 57 | — | |
| 58 | 0.88.2 | npm `latest` |

So reaching a toolchain Apple will still accept in April 2027 is five SDK
majors, not a version bump. **23 native packages move with it** — 13
`expo-*` and 10 `react-native-*` — and two of them are the riskiest
modules in the wallet:

- `expo-secure-store` — where private keys live.
- `expo-local-authentication` — biometric unlock.

A regression in either is a lost-funds or locked-out bug, not a cosmetic
one, so neither can ship on a green build alone: both need device testing
against a real wallet before release.

Recommended shape: upgrade **one SDK major at a time**, with an EAS build
and a device smoke test at each step, rather than one leap from 53 to 58.
The same note at the top of `app.config.js` — about the store `.aab` that
crashed on launch because no store build was ever device-tested — is the
precedent for why.

None of this can be checked in CI alone: `apps/mobile` has no
`node_modules` in the cloud session used to write this, and an iOS
compile needs macOS and Xcode. The deadline is April 2027, roughly 15
months out, so there is room to do it properly.

## Desktop
- `apps/desktop/electron-builder.yml` contains macOS and Windows packaging defaults.
- `keytar` is used for real desktop vault storage.

## CI
- GitHub Actions release workflow lives at `.github/workflows/release.yml`.
