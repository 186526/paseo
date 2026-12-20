const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod, withPodfile, withXcodeProject } = require("expo/config-plugins");

// Expo SDK 57 declares iOS 16.4 as its floor in places a build below it has to pass:
// every podspec's `s.platforms`, expo-modules-jsi's SPM manifest, and the availability
// attribute the Swift compiler attaches to each C++ class imported as a foreign reference
// type. The Podfile keeps `platform :ios, '16.4'` so CocoaPods resolves the unmodified
// podspecs, and the generated Pods project is lowered to 16.0 in a `post_install` hook.
//
// ExpoModulesCore's podspec is lowered on disk during prebuild because autolinking's
// `reconcile_expo_module_deployment_targets` runs after the Podfile's hooks and raises every
// Expo pod back to ExpoModulesCore's declared deployment target.
//
// `-disable-availability-checking` is confined to expo-modules-jsi. The flag does not just
// silence diagnostics: it leaves every `#available` query without a version range, and SILGen
// turns an empty range into `true` (SILGenAvailability.cpp, emitIfAvailableQuery). Built with
// it, the app called `UIKeyboardLayoutGuide.usesBottomSafeArea` (iOS 17.0) on iOS 16.1 inside
// react-native-keyboard-controller and aborted with an unrecognized selector. Every other
// target keeps the query and fails at run time instead.
const DEPLOYMENT_TARGET = "16.0";
const AVAILABILITY_FLAG = "-disable-availability-checking";

const PODSPEC_IOS_PLATFORM = /(:ios\s*=>\s*['"])(\d+\.\d+)(['"])/g;
const SPM_IOS_PLATFORM = /(\.iOS\(")(\d+\.\d+)("\))/g;
const SPM_SWIFT_FLAGS_ANCHOR = /^([ \t]*)"-no-verify-emitted-module-interface",$/m;
const IMMEDIATE_GUARD =
  /^([ \t]*)if #available\(macOS 26\.0, iOS 26\.0, watchOS 26\.0, tvOS 26\.0, \*\) \{$/m;
const IMMEDIATE_EXTENSION_ANCHOR = /^extension Task where Failure == any Error \{$/m;
const PODFILE_POST_INSTALL_ANCHOR = /^([ \t]*)post_install do \|installer\|$/m;
const PODFILE_MARKER = "# Lowered by packages/app/plugins/with-ios-16-deployment-target.js";

function compareVersions(left, right) {
  const [leftMajor, leftMinor] = left.split(".").map(Number);
  const [rightMajor, rightMinor] = right.split(".").map(Number);
  return leftMajor - rightMajor || leftMinor - rightMinor;
}

function lowerDeclarations(contents, pattern) {
  return contents.replace(pattern, (match, prefix, version, suffix) =>
    compareVersions(version, DEPLOYMENT_TARGET) > 0
      ? `${prefix}${DEPLOYMENT_TARGET}${suffix}`
      : match,
  );
}

// expo-modules-jsi builds its xcframework from an SPM package, so its Swift sources never see
// the Pods project's build settings. The flag has to live in the package manifest.
function addSpmAvailabilityFlag(contents) {
  if (contents.includes(`"${AVAILABILITY_FLAG}"`)) {
    return contents;
  }
  const anchor = contents.match(SPM_SWIFT_FLAGS_ANCHOR);
  if (!anchor) {
    throw new Error(
      "expo-modules-jsi's Package.swift no longer has the swiftSettings line " +
        '"-no-verify-emitted-module-interface"; update the plugin to match.',
    );
  }
  const indent = anchor[1];
  return contents.replace(
    SPM_SWIFT_FLAGS_ANCHOR,
    `${anchor[0]}\n${indent}"-Xfrontend",\n${indent}"${AVAILABILITY_FLAG}",`,
  );
}

// With availability checking off the compiler drops the range attached to `#available`, and
// codegen evaluates the empty range as true. `Task.immediate` ships only in the iOS 26 runtime
// and is imported weakly, so the folded guard turns the polyfill into a call through a null
// symbol. Foundation's version query reads the running OS at runtime and is not folded, so the
// polyfill keeps choosing between the two implementations on the device.
function addSpmImmediateRuntimeCheck(contents) {
  if (contents.includes("isOperatingSystemAtLeast")) {
    return contents;
  }
  if (!contents.match(IMMEDIATE_EXTENSION_ANCHOR) || !contents.match(IMMEDIATE_GUARD)) {
    throw new Error(
      "expo-modules-jsi's Task+immediate.swift no longer guards `Task.immediate` with " +
        "`#available(macOS 26.0, iOS 26.0, watchOS 26.0, tvOS 26.0, *)`; update the plugin.",
    );
  }
  const withImport = contents.replace(IMMEDIATE_EXTENSION_ANCHOR, "import Foundation\n\n$&");
  return withImport.replace(
    IMMEDIATE_GUARD,
    (match, indent) =>
      `${indent}if ProcessInfo.processInfo.isOperatingSystemAtLeast(\n` +
      `${indent}  OperatingSystemVersion(majorVersion: 26, minorVersion: 0, patchVersion: 0)\n` +
      `${indent}) {`,
  );
}

function podfileOverrideBlock(indent) {
  const line = (depth) => indent + "  ".repeat(depth);
  return [
    `${line(1)}${PODFILE_MARKER}.`,
    `${line(1)}deployment_target_settings = [`,
    `${line(2)}installer.pods_project.build_configurations,`,
    `${line(2)}*installer.pods_project.targets.map(&:build_configurations),`,
    `${line(1)}]`,
    `${line(1)}deployment_target_settings.flatten.each do |configuration|`,
    `${line(2)}configuration.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '${DEPLOYMENT_TARGET}'`,
    `${line(1)}end`,
  ].join("\n");
}

// The app's Podfile already carries a `post_install` hook that runs `react_native_post_install`.
// CocoaPods keeps a single hook per Podfile, so the override goes at the top of that block,
// where it runs before React Native's settings (which only raise targets to its own 15.1 floor).
// The app target itself gets no flag: its sources keep their availability checks.
function addPodfilePostInstallOverride(contents) {
  if (contents.includes(PODFILE_MARKER)) {
    return contents;
  }
  const anchor = contents.match(PODFILE_POST_INSTALL_ANCHOR);
  if (!anchor) {
    throw new Error(
      "the generated Podfile has no `post_install do |installer|` hook to extend; update the plugin.",
    );
  }
  return contents.replace(
    PODFILE_POST_INSTALL_ANCHOR,
    `${anchor[0]}\n${podfileOverrideBlock(anchor[1])}`,
  );
}

// The app target's deployment target is what `LC_BUILD_VERSION` records in the executable, so
// every configuration in the project is lowered, not just the app target's own.
function lowerXcodeProjectConfigurations(project) {
  let lowered = 0;
  for (const configuration of Object.values(project.pbxXCBuildConfigurationSection())) {
    const buildSettings = configuration.buildSettings;
    if (!buildSettings) continue;
    const current = buildSettings.IPHONEOS_DEPLOYMENT_TARGET;
    if (typeof current === "string" && compareVersions(current, DEPLOYMENT_TARGET) > 0) {
      buildSettings.IPHONEOS_DEPLOYMENT_TARGET = DEPLOYMENT_TARGET;
      lowered += 1;
    }
  }
  return { lowered };
}

function resolvePackageDir(packageName) {
  return path.dirname(require.resolve(`${packageName}/package.json`));
}

// Both files are read before the Pods project exists: the podspec by `pod install`, the
// manifest by the nested xcodebuild that builds the ExpoModulesJSI xcframework.
function installedSourceRewrites() {
  return [
    {
      filePath: path.join(resolvePackageDir("expo-modules-core"), "ExpoModulesCore.podspec"),
      rewrite: (contents) => lowerDeclarations(contents, PODSPEC_IOS_PLATFORM),
    },
    {
      filePath: path.join(resolvePackageDir("expo-modules-jsi"), "apple", "Package.swift"),
      rewrite: (contents) => addSpmAvailabilityFlag(lowerDeclarations(contents, SPM_IOS_PLATFORM)),
    },
    {
      filePath: path.join(
        resolvePackageDir("expo-modules-jsi"),
        "apple",
        "Sources",
        "ExpoModulesJSI",
        "Extensions",
        "Task+immediate.swift",
      ),
      rewrite: addSpmImmediateRuntimeCheck,
    },
  ];
}

function lowerInstalledSources() {
  for (const { filePath, rewrite } of installedSourceRewrites()) {
    const contents = fs.readFileSync(filePath, "utf8");
    const lowered = rewrite(contents);
    if (lowered !== contents) {
      fs.writeFileSync(filePath, lowered);
    }
  }
}

function withIos16DeploymentTarget(config) {
  const withSources = withDangerousMod(config, [
    "ios",
    async (modConfig) => {
      lowerInstalledSources();
      return modConfig;
    },
  ]);
  const withPods = withPodfile(withSources, (modConfig) => {
    modConfig.modResults.contents = addPodfilePostInstallOverride(modConfig.modResults.contents);
    return modConfig;
  });
  return withXcodeProject(withPods, (modConfig) => {
    const { lowered } = lowerXcodeProjectConfigurations(modConfig.modResults);
    console.log(`[ios-16] lowered ${lowered} build configuration(s) to iOS ${DEPLOYMENT_TARGET}`);
    return modConfig;
  });
}

module.exports = withIos16DeploymentTarget;
module.exports.DEPLOYMENT_TARGET = DEPLOYMENT_TARGET;
module.exports.AVAILABILITY_FLAG = AVAILABILITY_FLAG;
module.exports.PODFILE_MARKER = PODFILE_MARKER;
module.exports.compareVersions = compareVersions;
module.exports.lowerDeclarations = lowerDeclarations;
module.exports.addSpmAvailabilityFlag = addSpmAvailabilityFlag;
module.exports.addSpmImmediateRuntimeCheck = addSpmImmediateRuntimeCheck;
module.exports.addPodfilePostInstallOverride = addPodfilePostInstallOverride;
module.exports.lowerXcodeProjectConfigurations = lowerXcodeProjectConfigurations;
