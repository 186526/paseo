import { describe, expect, it } from "vitest";

const {
  DEPLOYMENT_TARGET,
  PODFILE_MARKER,
  addPodfilePostInstallOverride,
  addSpmAvailabilityFlag,
  compareVersions,
  lowerDeclarations,
  lowerXcodeProjectConfigurations,
} = require("./with-ios-16-deployment-target");

describe("withIos16DeploymentTarget", () => {
  it("lowers the podspec's iOS platform and leaves the other platforms alone", () => {
    const source = [
      "  s.platforms       = {",
      "    :ios => '16.4',",
      "    :tvos => '16.4'",
      "  }",
    ].join("\n");

    expect(lowerDeclarations(source, /(:ios\s*=>\s*['"])(\d+\.\d+)(['"])/g)).toBe(
      ["  s.platforms       = {", "    :ios => '16.0',", "    :tvos => '16.4'", "  }"].join("\n"),
    );
  });

  it("keeps declarations already at or below the target untouched", () => {
    const source = "  s.platforms = { :ios => '15.1' }";

    expect(lowerDeclarations(source, /(:ios\s*=>\s*['"])(\d+\.\d+)(['"])/g)).toBe(source);
  });

  it("lowers expo-modules-jsi's SPM platform and disables its availability checks", () => {
    const source = [
      "  platforms: [",
      '    .iOS("16.4"),',
      '    .tvOS("16.4"),',
      "  ],",
      "      swiftSettings: [",
      "        .unsafeFlags([",
      '          "-enable-library-evolution",',
      '          "-no-verify-emitted-module-interface",',
      '          "-Xcc", "-fmodule-map-file=\\(generatedModuleMap)",',
      "        ]),",
      "      ],",
    ].join("\n");

    const configured = addSpmAvailabilityFlag(
      lowerDeclarations(source, /(\.iOS\(")(\d+\.\d+)("\))/g),
    );

    expect(configured).toContain('.iOS("16.0"),');
    expect(configured).toContain('.tvOS("16.4"),');
    expect(configured).toContain(
      [
        '          "-no-verify-emitted-module-interface",',
        '          "-Xfrontend",',
        '          "-disable-availability-checking",',
      ].join("\n"),
    );
    expect(addSpmAvailabilityFlag(configured)).toBe(configured);
  });

  it("extends the Podfile's existing post_install hook instead of adding a second one", () => {
    const source = [
      'platform :ios, podfile_properties["ios.deploymentTarget"] || "16.4"',
      "",
      "target 'Paseo' do",
      "  post_install do |installer|",
      "    react_native_post_install(installer)",
      "  end",
      "end",
      "",
    ].join("\n");

    const configured = addPodfilePostInstallOverride(source);

    expect(configured.split("post_install do |installer|")).toHaveLength(2);
    expect(configured).toContain(PODFILE_MARKER);
    expect(configured).toContain("settings['IPHONEOS_DEPLOYMENT_TARGET'] = '16.0'");
    expect(configured).toContain("-Xfrontend -disable-availability-checking");
    expect(configured.indexOf(PODFILE_MARKER)).toBeLessThan(
      configured.indexOf("react_native_post_install"),
    );
    expect(addPodfilePostInstallOverride(configured)).toBe(configured);
  });

  it("lowers every build configuration and adds the quoted flag to each Swift target", () => {
    const section = {
      appRelease: {
        buildSettings: {
          IPHONEOS_DEPLOYMENT_TARGET: "16.4",
          OTHER_SWIFT_FLAGS: "-DRCT_NEW_ARCH_ENABLED",
        },
      },
      projectDebug: { buildSettings: { IPHONEOS_DEPLOYMENT_TARGET: "16.4" } },
      alreadyLower: { buildSettings: { IPHONEOS_DEPLOYMENT_TARGET: "15.1" } },
      noSettings: {},
    };
    const project = { pbxXCBuildConfigurationSection: () => section };

    expect(lowerXcodeProjectConfigurations(project)).toEqual({
      deploymentTargets: 2,
      swiftFlags: 3,
    });
    expect(section.appRelease.buildSettings).toEqual({
      IPHONEOS_DEPLOYMENT_TARGET: "16.0",
      OTHER_SWIFT_FLAGS: '"-DRCT_NEW_ARCH_ENABLED -Xfrontend -disable-availability-checking"',
    });
    expect(section.projectDebug.buildSettings).toEqual({
      IPHONEOS_DEPLOYMENT_TARGET: "16.0",
      OTHER_SWIFT_FLAGS: '"$(inherited) -Xfrontend -disable-availability-checking"',
    });
    expect(section.alreadyLower.buildSettings).toEqual({
      IPHONEOS_DEPLOYMENT_TARGET: "15.1",
      OTHER_SWIFT_FLAGS: '"$(inherited) -Xfrontend -disable-availability-checking"',
    });
    expect(section.noSettings).toEqual({});
  });

  it("leaves an already-quoted flag alone and re-quotes an unquoted one once", () => {
    const sameProject = {
      pbxXCBuildConfigurationSection: () => ({
        config: {
          buildSettings: { OTHER_SWIFT_FLAGS: "-Xfrontend -disable-availability-checking" },
        },
      }),
    };
    expect(lowerXcodeProjectConfigurations(sameProject)).toEqual({
      deploymentTargets: 0,
      swiftFlags: 0,
    });

    const unquotedConfig = {
      buildSettings: { OTHER_SWIFT_FLAGS: "$(inherited) -DRCT_NEW_ARCH_ENABLED" },
    };
    lowerXcodeProjectConfigurations({
      pbxXCBuildConfigurationSection: () => ({ config: unquotedConfig }),
    });
    expect(unquotedConfig.buildSettings.OTHER_SWIFT_FLAGS).toBe(
      '"$(inherited) -DRCT_NEW_ARCH_ENABLED -Xfrontend -disable-availability-checking"',
    );
  });

  it("compares versions by major and minor", () => {
    expect(compareVersions("16.0", "16.4")).toBeLessThan(0);
    expect(compareVersions("17.0", "16.4")).toBeGreaterThan(0);
    expect(compareVersions(DEPLOYMENT_TARGET, "16.0")).toBe(0);
  });
});
