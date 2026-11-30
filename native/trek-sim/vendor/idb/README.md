# Vendored idb

From https://github.com/facebook/idb at 6109eb239979a5ff2550f86502307d0afb5c6889 (2026-11-30), MIT (LICENSE).
Modules: FBControlCoreObjC, FBControlCore, FBVideoCore, FBSimulatorControl, FBSimulatorServices, FBSimulatorVideo,
FBSimulatorAX, SimulatorIPC, FBSimulatorBridgeProtocol, and PrivateHeaders for CoreSimulator, CoreSimDeviceIO,
SimulatorApp, AccessibilityPlatformTranslation, AXRuntime, SimulatorKit, DTXConnectionServices, CoreSimulatorUtilities.
Left out: FBSimulatorVideo/Recorder, FBSimulatorAX/IdleSync (and so the Shimulator modules), every README and test.
Built by ../../Package.swift (SwiftPM), not idb's xcodegen project.

Local changes:
- `PrivateHeaders/CoreSimulator/CoreSimulator.tbd` and
  `PrivateHeaders/AccessibilityPlatformTranslation/AccessibilityPlatformTranslation.tbd`: `x86_64-macos` added to every
  `targets:` list (top level and `exports:`), next to `arm64-macos`. Upstream lists only arm64, so the x86_64 slice of a
  universal build (`npm run sim:build:universal`) failed to link with "tapi error: missing required architecture
  x86_64". The stubs only name the symbols for a weak link, and neither file has per-target `uuids:`, so nothing else
  changed. On macOS 27 / Xcode 27 the real CoreSimulator and SimulatorKit are arm64e-only, so the x86_64 slice links
  and starts but its hello reports CoreSimulator could not load (checked under Rosetta, 2026-11-30).
