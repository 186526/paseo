const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod, withXcodeProject } = require("expo/config-plugins");

// Expo SDK 56 raised every Expo podspec to `:ios => '16.4'`, and CocoaPods refuses to
// resolve a Podfile whose platform is lower than a pod's declared platform. Lowering the
// app's deployment target therefore requires rewriting the installed podspecs before
// `pod install`. ExpoModulesJSI additionally pins the floor in its SPM manifest, which its
// xcframework build phase compiles against.
//
// Each rule captures the leading text, the version, and the trailing text, so a rewrite
// keeps the original quoting style.
const PODSPEC_RULES = [
  /(:ios\s*=>\s*['"])(\d+\.\d+)(['"])/g,
  /(\.platforms?\s*=\s*:ios\s*,\s*['"])(\d+\.\d+)(['"])/g,
  /(\.ios\.deployment_target\s*=\s*['"])(\d+\.\d+)(['"])/g,
];
const SPM_RULES = [/(\.iOS\(")(\d+\.\d+)("\))/g];
const SKIPPED_DIRECTORIES = new Set([".bin", ".cache", ".git"]);

function compareVersions(left, right) {
  const [leftMajor, leftMinor] = left.split(".").map(Number);
  const [rightMajor, rightMinor] = right.split(".").map(Number);
  return leftMajor - rightMajor || leftMinor - rightMinor;
}

function lowerDeclarations(contents, rules, deploymentTarget) {
  return rules.reduce(
    (lowered, rule) =>
      lowered.replace(rule, (match, prefix, version, suffix) =>
        compareVersions(version, deploymentTarget) > 0
          ? `${prefix}${deploymentTarget}${suffix}`
          : match,
      ),
    contents,
  );
}

function listModuleRoots(projectRoot) {
  const repoRoot = path.resolve(projectRoot, "../..");
  return [...new Set([projectRoot, repoRoot])]
    .map((root) => path.join(root, "node_modules"))
    .filter((root) => fs.existsSync(root));
}

// npm links workspace packages into node_modules as symlinks, and readdirSync reports them
// as symbolic links rather than directories, so this walk only visits installed packages.
function collectModuleFiles(root, files) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      collectModuleFiles(path.join(root, entry.name), files);
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".podspec")) {
        files.push({ filePath: path.join(root, entry.name), rules: PODSPEC_RULES });
      } else if (entry.name === "Package.swift") {
        files.push({ filePath: path.join(root, entry.name), rules: SPM_RULES });
      }
    }
  }
}

function lowerModuleDeploymentTargets(moduleRoots, deploymentTarget) {
  const files = [];
  for (const moduleRoot of moduleRoots) {
    collectModuleFiles(moduleRoot, files);
  }

  let loweredCount = 0;
  for (const { filePath, rules } of files) {
    const contents = fs.readFileSync(filePath, "utf8");
    const lowered = lowerDeclarations(contents, rules, deploymentTarget);
    if (lowered === contents) continue;
    fs.writeFileSync(filePath, lowered);
    loweredCount += 1;
  }
  return loweredCount;
}

// `ios.deploymentTarget` only reaches the app target's build configurations. The project-level
// configurations keep the template's floor, and CocoaPods targets that inherit from them then
// build above the app's own value, so lower every configuration in the project as well.
function lowerXcodeProjectDeploymentTargets(project, deploymentTarget) {
  let loweredCount = 0;
  for (const configuration of Object.values(project.pbxXCBuildConfigurationSection())) {
    const buildSettings = configuration.buildSettings;
    const current = buildSettings?.IPHONEOS_DEPLOYMENT_TARGET;
    if (typeof current !== "string" || compareVersions(current, deploymentTarget) <= 0) continue;
    buildSettings.IPHONEOS_DEPLOYMENT_TARGET = deploymentTarget;
    loweredCount += 1;
  }
  return loweredCount;
}

function withModuleDeploymentTarget(config) {
  const deploymentTarget = config.ios?.deploymentTarget;
  if (!deploymentTarget) {
    return config;
  }
  const withModules = withDangerousMod(config, [
    "ios",
    async (modConfig) => {
      const moduleRoots = listModuleRoots(modConfig.modRequest.projectRoot);
      if (moduleRoots.length === 0) {
        return modConfig;
      }
      const loweredCount = lowerModuleDeploymentTargets(moduleRoots, deploymentTarget);
      console.log(
        `[deployment-target] lowered ${loweredCount} module file(s) to iOS ${deploymentTarget}`,
      );
      return modConfig;
    },
  ]);
  return withXcodeProject(withModules, (modConfig) => {
    const loweredCount = lowerXcodeProjectDeploymentTargets(modConfig.modResults, deploymentTarget);
    console.log(
      `[deployment-target] lowered ${loweredCount} build configuration(s) to iOS ${deploymentTarget}`,
    );
    return modConfig;
  });
}

module.exports = withModuleDeploymentTarget;
module.exports.PODSPEC_RULES = PODSPEC_RULES;
module.exports.SPM_RULES = SPM_RULES;
module.exports.compareVersions = compareVersions;
module.exports.lowerDeclarations = lowerDeclarations;
module.exports.lowerModuleDeploymentTargets = lowerModuleDeploymentTargets;
module.exports.lowerXcodeProjectDeploymentTargets = lowerXcodeProjectDeploymentTargets;
