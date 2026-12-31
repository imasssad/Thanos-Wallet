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

## Desktop
- `apps/desktop/electron-builder.yml` contains macOS and Windows packaging defaults.
- `keytar` is used for real desktop vault storage.

## CI
- GitHub Actions release workflow lives at `.github/workflows/release.yml`.
