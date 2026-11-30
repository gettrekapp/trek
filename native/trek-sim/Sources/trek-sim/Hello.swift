import Foundation

let helperVersion = "1.0.0"
let minimumXcodeMajor = 27
let firstDTUHIDCoreSimulator = "1155.4"
let coreSimulatorInfoPlist = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Resources/Info.plist"

struct HelloInfo {
  var ok: Bool
  var problem: String?
  var xcodeVersion: String?
  var xcodePath: String?
  var coreSimulatorVersion: String?
}

/// The selected developer dir: DEVELOPER_DIR, then xcode-select's link, then `xcode-select --print-path`.
func developerDirectory() -> String? {
  if let env = ProcessInfo.processInfo.environment["DEVELOPER_DIR"], !env.isEmpty { return env }
  if let link = try? FileManager.default.destinationOfSymbolicLink(atPath: "/var/db/xcode_select_link") { return link }
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/bin/xcode-select")
  p.arguments = ["--print-path"]
  let pipe = Pipe()
  p.standardOutput = pipe
  p.standardError = FileHandle.nullDevice
  guard (try? p.run()) != nil else { return nil }
  let data = pipe.fileHandleForReading.readDataToEndOfFile()
  p.waitUntilExit()
  guard p.terminationStatus == 0 else { return nil }
  let path = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
  return path.isEmpty ? nil : path
}

func plistString(_ path: String, _ key: String) -> String? {
  (NSDictionary(contentsOfFile: path) as? [String: Any])?[key] as? String
}

func checkHost() -> HelloInfo {
  let env = ProcessInfo.processInfo.environment
  guard let dev = developerDirectory(), !dev.contains("CommandLineTools") else {
    return HelloInfo(ok: false, problem: "Needs Xcode \(minimumXcodeMajor) or later (no Xcode is selected; run xcode-select -s /Applications/Xcode.app)")
  }
  // TREK_SIM_XCODE_INFO_PLIST is for tests only: it stands in for <Xcode.app>/Contents/Info.plist.
  let xcodePlist = env["TREK_SIM_XCODE_INFO_PLIST"] ?? ((dev as NSString).deletingLastPathComponent + "/Info.plist")
  let xcode = plistString(xcodePlist, "CFBundleShortVersionString")
  let coreSim = plistString(coreSimulatorInfoPlist, "CFBundleVersion")
  var info = HelloInfo(ok: true, xcodeVersion: xcode, xcodePath: dev, coreSimulatorVersion: coreSim)
  let major = Int(xcode?.split(separator: ".").first ?? "") ?? 0
  if major < minimumXcodeMajor {
    info.ok = false
    info.problem = "Needs Xcode \(minimumXcodeMajor) or later (found \(xcode ?? "none"))"
  } else if let coreSim, coreSim.compare(firstDTUHIDCoreSimulator, options: .numeric) == .orderedAscending {
    info.ok = false
    info.problem = "Needs CoreSimulator \(firstDTUHIDCoreSimulator) or later (found \(coreSim)); open Xcode once to finish its install"
  } else if coreSim == nil {
    info.ok = false
    info.problem = "CoreSimulator is not installed; open Xcode once to finish its install"
  }
  return info
}
