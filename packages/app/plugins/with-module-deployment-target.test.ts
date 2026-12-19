import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const {
  PODSPEC_RULES,
  SPM_RULES,
  compareVersions,
  lowerDeclarations,
  lowerModuleDeploymentTargets,
  lowerXcodeProjectDeploymentTargets,
} = require("./with-module-deployment-target");

describe("withModuleDeploymentTarget", () => {
  it("lowers a podspec platforms hash and leaves the other platforms alone", () => {
    const source = "  s.platforms = {\n    :ios => '16.4',\n    :tvos => '16.4'\n  }\n";
    expect(lowerDeclarations(source, PODSPEC_RULES, "16.0")).toBe(
      "  s.platforms = {\n    :ios => '16.0',\n    :tvos => '16.4'\n  }\n",
    );
  });

  it("keeps the quoting style and skips declarations already at or below the target", () => {
    const source = [
      '  s.platforms = { ios: "11.0", :osx => "10.15" }',
      "  s.platform = :ios, '12.4'",
      '  s.ios.deployment_target = "12.4"',
      "",
    ].join("\n");
    expect(lowerDeclarations(source, PODSPEC_RULES, "16.0")).toBe(source);
  });

  it("lowers ExpoModulesJSI's SPM manifest so its xcframework builds for the target", () => {
    const source = ['    .iOS("16.4"),', '    .tvOS("16.4"),', '    .macOS("13.4"),'].join("\n");
    expect(lowerDeclarations(source, SPM_RULES, "16.0")).toBe(
      ['    .iOS("16.0"),', '    .tvOS("16.4"),', '    .macOS("13.4"),'].join("\n"),
    );
  });

  it("compares versions by major and minor", () => {
    expect(compareVersions("16.0", "16.4")).toBeLessThan(0);
    expect(compareVersions("17.0", "16.4")).toBeGreaterThan(0);
    expect(compareVersions("16.0", "16.0")).toBe(0);
  });

  it("rewrites installed module files and reports how many changed", () => {
    const root = mkdtempSync(join(tmpdir(), "paseo-deployment-target-"));
    try {
      const packageDir = join(root, "node_modules", "example-module");
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(
        join(packageDir, "Example.podspec"),
        "  s.platforms = { :ios => '16.4', :tvos => '16.4' }\n",
      );
      writeFileSync(join(packageDir, "Package.swift"), '    .iOS("16.4"),\n');

      expect(lowerModuleDeploymentTargets([join(root, "node_modules")], "16.0")).toBe(2);
      expect(readFileSync(join(packageDir, "Example.podspec"), "utf8")).toBe(
        "  s.platforms = { :ios => '16.0', :tvos => '16.4' }\n",
      );
      expect(readFileSync(join(packageDir, "Package.swift"), "utf8")).toBe('    .iOS("16.0"),\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lowers every build configuration in the Xcode project, not only the app target's", () => {
    const section = {
      appDebug: { buildSettings: { IPHONEOS_DEPLOYMENT_TARGET: "16.4" } },
      projectRelease: { buildSettings: { IPHONEOS_DEPLOYMENT_TARGET: "16.4" } },
      alreadyLower: { buildSettings: { IPHONEOS_DEPLOYMENT_TARGET: "15.1" } },
      androidStyle: { buildSettings: { ANDROID_PLATFORM: "16.4" } },
    };
    const project = { pbxXCBuildConfigurationSection: () => section };

    expect(lowerXcodeProjectDeploymentTargets(project, "16.0")).toBe(2);
    expect(section.appDebug.buildSettings).toEqual({ IPHONEOS_DEPLOYMENT_TARGET: "16.0" });
    expect(section.projectRelease.buildSettings).toEqual({ IPHONEOS_DEPLOYMENT_TARGET: "16.0" });
    expect(section.alreadyLower.buildSettings).toEqual({ IPHONEOS_DEPLOYMENT_TARGET: "15.1" });
  });
});
