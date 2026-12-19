const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod, withPodfile, withXcodeProject } = require("expo/config-plugins");

// Expo SDK 57 declares iOS 16.4 as its floor in places a build below it has to pass:
// every podspec's `s.platforms`, expo-modules-jsi's SPM manifest, and the availability
// attribute the Swift compiler attaches to each C++ class imported as a foreign reference
// type. The Podfile keeps `platform :ios, '16.4'` so CocoaPods resolves the unmodified
// podspecs, and the generated Pods project is lowered to 16.0 in a `post_install` hook with
// the availability diagnostics switched off.
//
// ExpoModulesCore's podspec is lowered on disk during prebuild because autolinking's
// `reconcile_expo_module_deployment_targets` runs after the Podfile's hooks and raises every
// Expo pod back to ExpoModulesCore's declared deployment target.
const DEPLOYMENT_TARGET = "16.0";
const AVAILABILITY_FLAG = "-disable-availability-checking";
const SWIFT_FLAG_PAIR = `-Xfrontend ${AVAILABILITY_FLAG}`;

const PODSPEC_IOS_PLATFORM = /(:ios\s*=>\s*['"])(\d+\.\d+)(['"])/g;
const SPM_IOS_PLATFORM = /(\.iOS\(")(\d+\.\d+)("\))/g;
const SPM_SWIFT_FLAGS_ANCHOR = /^([ \t]*)"-no-verify-emitted-module-interface",$/m;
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

function podfileOverrideBlock(indent) {
  const line = (depth) => indent + "  ".repeat(depth);
  return [
    `${line(1)}${PODFILE_MARKER}: the pods compile against iOS ${DEPLOYMENT_TARGET} and skip`,
    `${line(1)}# the Swift 5.8 availability diagnostics Expo's podspecs declare.`,
    `${line(1)}deployment_target_settings = [`,
    `${line(2)}installer.pods_project.build_configurations,`,
    `${line(2)}*installer.pods_project.targets.map(&:build_configurations),`,
    `${line(1)}]`,
    `${line(1)}deployment_target_settings.flatten.each do |configuration|`,
    `${line(2)}settings = configuration.build_settings`,
    `${line(2)}settings['IPHONEOS_DEPLOYMENT_TARGET'] = '${DEPLOYMENT_TARGET}'`,
    `${line(2)}swift_flags = settings['OTHER_SWIFT_FLAGS'] || '$(inherited)'`,
    `${line(2)}next if swift_flags.include?('${AVAILABILITY_FLAG}')`,
    `${line(2)}settings['OTHER_SWIFT_FLAGS'] = "#{swift_flags} ${SWIFT_FLAG_PAIR}"`,
    `${line(1)}end`,
  ].join("\n");
}

// The app's Podfile already carries a `post_install` hook that runs `react_native_post_install`.
// CocoaPods keeps a single hook per Podfile, so the override goes at the top of that block,
// where it runs before React Native's settings (which only raise targets to its own 15.1 floor).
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

// `xcode` writes build settings as-is, and a value containing a space must be double-quoted
// in the pbxproj or the file stops parsing (`Dictionary missing ';' after key-value pair`).
function quoteBuildSetting(value) {
  return /\s/.test(value) ? `"${value}"` : value;
}

function appendAvailabilityFlag(buildSettings) {
  const current = buildSettings.OTHER_SWIFT_FLAGS;
  const unquoted = typeof current === "string" ? current.replace(/^"(.*)"$/, "$1") : "";
  const base = unquoted.length > 0 ? unquoted : "$(inherited)";
  if (base.includes(AVAILABILITY_FLAG)) {
    return false;
  }
  buildSettings.OTHER_SWIFT_FLAGS = quoteBuildSetting(`${base} ${SWIFT_FLAG_PAIR}`);
  return true;
}

// The app target's deployment target is what `LC_BUILD_VERSION` records in the executable, so
// every configuration in the project is lowered, not just the app target's own.
function lowerXcodeProjectConfigurations(project) {
  let deploymentTargets = 0;
  let swiftFlags = 0;
  for (const configuration of Object.values(project.pbxXCBuildConfigurationSection())) {
    const buildSettings = configuration.buildSettings;
    if (!buildSettings) continue;
    const current = buildSettings.IPHONEOS_DEPLOYMENT_TARGET;
    if (typeof current === "string" && compareVersions(current, DEPLOYMENT_TARGET) > 0) {
      buildSettings.IPHONEOS_DEPLOYMENT_TARGET = DEPLOYMENT_TARGET;
      deploymentTargets += 1;
    }
    if (appendAvailabilityFlag(buildSettings)) {
      swiftFlags += 1;
    }
  }
  return { deploymentTargets, swiftFlags };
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
    const { deploymentTargets, swiftFlags } = lowerXcodeProjectConfigurations(modConfig.modResults);
    console.log(
      `[ios-16] lowered ${deploymentTargets} build configuration(s) to iOS ${DEPLOYMENT_TARGET} ` +
        `and flagged ${swiftFlags} for the availability check`,
    );
    return modConfig;
  });
}

module.exports = withIos16DeploymentTarget;
module.exports.DEPLOYMENT_TARGET = DEPLOYMENT_TARGET;
module.exports.PODFILE_MARKER = PODFILE_MARKER;
module.exports.compareVersions = compareVersions;
module.exports.lowerDeclarations = lowerDeclarations;
module.exports.addSpmAvailabilityFlag = addSpmAvailabilityFlag;
module.exports.addPodfilePostInstallOverride = addPodfilePostInstallOverride;
module.exports.lowerXcodeProjectConfigurations = lowerXcodeProjectConfigurations;
