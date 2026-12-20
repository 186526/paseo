import { describe, expect, it } from "vitest";

const {
  AVAILABILITY_FLAG,
  DEPLOYMENT_TARGET,
  PODFILE_MARKER,
  addPodfilePostInstallOverride,
  addSpmAvailabilityFlag,
  addSpmImmediateRuntimeCheck,
  compareVersions,
  guardExpoUiPresentationModifiers,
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

  it("replaces the folded Task.immediate guard with a runtime OS version check", () => {
    const source = [
      "// swift-format-ignore-file: AlwaysUseLowerCamelCase",
      "",
      "extension Task where Failure == any Error {",
      "  @discardableResult",
      "  public static func immediate_polyfill() -> Task<Success, any Error> {",
      "    if #available(macOS 26.0, iOS 26.0, watchOS 26.0, tvOS 26.0, *) {",
      "      return Task.immediate()",
      "    } else {",
      "      return Task(priority: .high) {}",
      "    }",
      "  }",
      "}",
    ].join("\n");

    const configured = addSpmImmediateRuntimeCheck(source);

    expect(configured).toContain("import Foundation");
    expect(configured).toContain(
      [
        "    if ProcessInfo.processInfo.isOperatingSystemAtLeast(",
        "      OperatingSystemVersion(majorVersion: 26, minorVersion: 0, patchVersion: 0)",
        "    ) {",
      ].join("\n"),
    );
    expect(configured).not.toContain("#available");
    expect(configured).toContain("return Task.immediate()");
    expect(addSpmImmediateRuntimeCheck(configured)).toBe(configured);
  });

  it("refuses to rewrite a polyfill whose guard moved", () => {
    expect(() => addSpmImmediateRuntimeCheck("extension Task {\n  // no guard\n}\n")).toThrow(
      /Task\+immediate\.swift/,
    );
  });

  it("guards @expo/ui's iOS 16.4 presentation modifiers", () => {
    const source = [
      "// MARK: - Presentation Corner Radius",
      "",
      "internal struct PresentationCornerRadiusModifier: ViewModifier, Record {",
      "  @Field var cornerRadius: Double?",
      "",
      "  func body(content: Content) -> some View {",
      "    content.presentationCornerRadius(cornerRadius.map { CGFloat($0) })",
      "  }",
      "}",
      "",
      "// MARK: - Presentation Background",
      "",
      "internal struct PresentationBackgroundModifier: ViewModifier, Record {",
      "  @Field var style: ShapeStyleValue?",
      "",
      "  func body(content: Content) -> some View {",
      "    if let shapeStyle = style?.toAnyShapeStyle() {",
      "      content.presentationBackground(shapeStyle)",
      "    } else {",
      "      content",
      "    }",
      "  }",
      "}",
    ].join("\n");

    const configured = guardExpoUiPresentationModifiers(source);

    expect(configured.match(/if #available\(iOS 16\.4, tvOS 16\.4, \*\)/g)).toHaveLength(2);
    expect(configured).toContain("      content.presentationCornerRadius(cornerRadius.map");
    expect(configured).toContain("        content.presentationBackground(shapeStyle)");
    expect(guardExpoUiPresentationModifiers(configured)).toBe(configured);
  });

  it("refuses to rewrite @expo/ui when the modifiers moved", () => {
    expect(() => guardExpoUiPresentationModifiers("struct Unrelated {}\n")).toThrow(
      /PresentationModifiers\.swift/,
    );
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
    expect(configured).toContain(
      "configuration.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '16.0'",
    );
    expect(configured).not.toContain(AVAILABILITY_FLAG);
    expect(configured.indexOf(PODFILE_MARKER)).toBeLessThan(
      configured.indexOf("react_native_post_install"),
    );
    expect(addPodfilePostInstallOverride(configured)).toBe(configured);
  });

  it("lowers every build configuration and leaves the Swift flags alone", () => {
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

    expect(lowerXcodeProjectConfigurations(project)).toEqual({ lowered: 2 });
    expect(section.appRelease.buildSettings).toEqual({
      IPHONEOS_DEPLOYMENT_TARGET: "16.0",
      OTHER_SWIFT_FLAGS: "-DRCT_NEW_ARCH_ENABLED",
    });
    expect(section.projectDebug.buildSettings).toEqual({ IPHONEOS_DEPLOYMENT_TARGET: "16.0" });
    expect(section.alreadyLower.buildSettings).toEqual({ IPHONEOS_DEPLOYMENT_TARGET: "15.1" });
    expect(section.noSettings).toEqual({});
  });

  it("compares versions by major and minor", () => {
    expect(compareVersions("16.0", "16.4")).toBeLessThan(0);
    expect(compareVersions("17.0", "16.4")).toBeGreaterThan(0);
    expect(compareVersions(DEPLOYMENT_TARGET, "16.0")).toBe(0);
  });
});
