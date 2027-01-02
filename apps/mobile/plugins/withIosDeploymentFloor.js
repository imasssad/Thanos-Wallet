// Expo config plugin — raises every Pods target to the minimum iOS deployment
// target Xcode 27 will accept.
//
// THE FAILURE
// EAS build 77d483d0 (2027-01-02), the first on the `latest` image after
// eas.json came off the Xcode 26.6 pin, failed in fastlane with three errors
// of one shape:
//
//   The iOS deployment target 'IPHONEOS_DEPLOYMENT_TARGET' is set to 9.0, but
//   the range of supported deployment target versions is 15.0 to 27.1.x.
//     (in target 'RNCAsyncStorage-RNCAsyncStorage_resources' from project 'Pods')
//   ... 11.0 (Sentry-Sentry) ... 12.4 (RNSVG-RNSVGFilters)
//
// Xcode 27 refuses to build anything targeting below iOS 15. Note what the
// three are: all RESOURCE BUNDLE targets, which CocoaPods generates from each
// podspec's own deployment target rather than from the Podfile `platform`
// line. The Podfile already says `platform :ios, '15.1'`, and it does not help
// — the platform sets a floor for the pod's main target, not for the resource
// bundles it generates alongside it.
//
// This is NOT React Native 0.79 failing to compile under Xcode 27, which was
// the feared outcome. The Swift and Objective-C all built; three stale
// podspec minimums stopped the link. An SDK upgrade is not required to clear
// it.
//
// THE FIX
// Walk every target in the Pods project after CocoaPods has generated them and
// raise any deployment target below the floor, leaving anything already higher
// alone. The resource bundles are walked a second time through
// `target_installation_results`, the same route the template's own
// CODE_SIGNING_ALLOWED loop uses, because a resource bundle target does not
// always appear in `pods_project.targets` on every CocoaPods version.
//
// Injected after react_native_post_install(...) so RN's own pass, which
// re-normalises build settings, has already run and cannot undo it — the same
// placement and reasoning as withFmtConstevalFix beside this file. Idempotent
// via a marker comment, and re-applied on every `expo prebuild` on EAS, so no
// committed ios/ directory is needed.
//
// THE FLOOR is 15.1, matching `platform :ios` in the Expo SDK 53 Podfile and
// the ios.deploymentTarget now set explicitly in app.json, so the app target,
// the platform and the pods all state one number.
const { withDangerousMod } = require('@expo/config-plugins');
const fs = require('fs');
const path = require('path');

const MARKER = 'iOS deployment floor for Xcode 27';
const FLOOR = '15.1';

const INJECT = [
  '',
  `    # --- ${MARKER} — injected by withIosDeploymentFloor ---`,
  `    # Xcode 27 rejects any target below iOS 15. Several podspecs still`,
  `    # declare 9.0-12.4, and their generated resource bundles inherit it.`,
  '    ios_floor_fix = Gem::Version.new(' + `'${FLOOR}'` + ')',
  '    ios_floor_raise = lambda do |build_config|',
  "      current = build_config.build_settings['IPHONEOS_DEPLOYMENT_TARGET']",
  '      if current.nil? || current.to_s.empty? || Gem::Version.new(current.to_s) < ios_floor_fix',
  `        build_config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '${FLOOR}'`,
  '      end',
  '    end',
  '    installer.pods_project.targets.each do |ios_floor_target|',
  '      ios_floor_target.build_configurations.each { |c| ios_floor_raise.call(c) }',
  '    end',
  '    installer.target_installation_results.pod_target_installation_results',
  '      .each do |_ios_floor_name, ios_floor_result|',
  '      ios_floor_result.resource_bundle_targets.each do |ios_floor_bundle|',
  '        ios_floor_bundle.build_configurations.each { |c| ios_floor_raise.call(c) }',
  '      end',
  '    end',
  `    # --- end ${MARKER} ---`,
].join('\n');

const ANCHOR = /react_native_post_install\([\s\S]*?\n[ \t]*\)/;

module.exports = function withIosDeploymentFloor(config) {
  return withDangerousMod(config, [
    'ios',
    (cfg) => {
      const podfilePath = path.join(cfg.modRequest.platformProjectRoot, 'Podfile');
      if (!fs.existsSync(podfilePath)) return cfg;

      let contents = fs.readFileSync(podfilePath, 'utf8');
      if (contents.includes(MARKER)) return cfg;

      if (ANCHOR.test(contents)) {
        contents = contents.replace(ANCHOR, (m) => `${m}\n${INJECT}`);
      } else {
        const blockStart = contents.indexOf('post_install do |installer|');
        if (blockStart === -1) {
          throw new Error(
            'withIosDeploymentFloor: no react_native_post_install(...) and no post_install ' +
              'block in the generated Podfile — cannot raise the iOS deployment floor, and ' +
              'Xcode 27 will reject the pods that sit below it.',
          );
        }
        const tail = contents.slice(blockStart);
        const endMatch = tail.match(/\n[ \t]*end[ \t]*(\r?\n)?[ \t]*$/);
        if (!endMatch) {
          throw new Error(
            'withIosDeploymentFloor: found post_install but could not locate its closing "end".',
          );
        }
        const insertAt = blockStart + endMatch.index;
        contents = contents.slice(0, insertAt) + `\n${INJECT}` + contents.slice(insertAt);
      }

      fs.writeFileSync(podfilePath, contents);
      return cfg;
    },
  ]);
};
