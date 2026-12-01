// swift-tools-version:6.0
// trek-sim: Trek's iOS Simulator helper (iOS Simulator S1a). Builds vendored idb (vendor/idb, MIT) with SwiftPM.
import PackageDescription

// Private Apple modules (CoreSimulator, SimulatorKit, ...) resolve through PrivateHeaders/<Name>/module.modulemap.
let ph = Context.packageDirectory + "/vendor/idb/PrivateHeaders"
let privateModules: [SwiftSetting] = [.unsafeFlags(["-I", ph])]
// The same upcoming features idb's project.yml turns on for these modules.
let idbSwift: [SwiftSetting] = privateModules + [
  .enableUpcomingFeature("MemberImportVisibility"),
  .enableUpcomingFeature("ExistentialAny"),
]

func idb(_ name: String, deps: [Target.Dependency], exclude: [String] = []) -> Target {
  .target(name: name, dependencies: deps, path: "vendor/idb/\(name)", exclude: exclude, swiftSettings: idbSwift)
}

let package = Package(
  name: "trek-sim",
  platforms: [.macOS(.v15)],
  targets: [
    .target(name: "FBControlCoreObjC", path: "vendor/idb/FBControlCoreObjC", publicHeadersPath: "include",
            cSettings: [.unsafeFlags(["-fobjc-arc", "-fobjc-arc-exceptions"])]),
    idb("SimulatorIPC", deps: []),
    idb("FBSimulatorBridgeProtocol", deps: []),
    idb("FBControlCore", deps: ["FBControlCoreObjC"]),
    idb("FBVideoCore", deps: ["FBControlCore", "FBControlCoreObjC"]),
    idb("FBSimulatorControl", deps: ["FBControlCore", "FBControlCoreObjC", "FBSimulatorBridgeProtocol", "SimulatorIPC"]),
    idb("FBSimulatorServices", deps: ["FBControlCore", "FBControlCoreObjC", "FBSimulatorBridgeProtocol", "FBSimulatorControl", "SimulatorIPC"]),
    idb("FBSimulatorVideo", deps: ["FBControlCore", "FBControlCoreObjC", "FBSimulatorBridgeProtocol", "FBSimulatorControl", "FBVideoCore", "SimulatorIPC"]),
    idb("FBSimulatorAX", deps: ["FBControlCore", "FBControlCoreObjC", "FBSimulatorBridgeProtocol", "FBSimulatorControl", "FBSimulatorServices", "SimulatorIPC"]),
    .executableTarget(
      name: "trek-sim",
      dependencies: [
        "FBControlCore", "FBSimulatorControl", "FBSimulatorVideo", "FBVideoCore", "FBSimulatorAX", "FBSimulatorServices",
      ],
      path: "Sources/trek-sim",
      swiftSettings: privateModules + [.unsafeFlags(["-parse-as-library"])],
      linkerSettings: [
        .unsafeFlags([
          "-Xlinker", "-weak_library", "-Xlinker", "\(ph)/CoreSimulator/CoreSimulator.tbd",
          "-Xlinker", "-weak_library", "-Xlinker", "\(ph)/AccessibilityPlatformTranslation/AccessibilityPlatformTranslation.tbd"
        ]),
        .linkedFramework("AVFoundation"), .linkedFramework("CoreMedia"), .linkedFramework("CoreVideo"),
        .linkedFramework("VideoToolbox"), .linkedFramework("IOSurface"), .linkedFramework("Metal"),
        .linkedFramework("QuartzCore"), .linkedFramework("CoreImage"), .linkedFramework("CoreText"),
        .linkedFramework("ImageIO"), .linkedFramework("AppKit"), .linkedFramework("ServiceManagement"),
        .linkedFramework("UniformTypeIdentifiers"), .linkedFramework("IOKit")
      ]
    )
  ]
)
