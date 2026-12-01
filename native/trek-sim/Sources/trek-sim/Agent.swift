// The agent ops (iOS Simulator S4): what the sim_* MCP tools read from and do to a booted device. Sizes and frames
// are device points, the space taps are given in.
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import FBControlCore
import FBSimulatorAX
import FBSimulatorControl

/// The device, which must be booted.
func bootedSimulator(_ hub: DeviceHub, _ request: Request) throws -> Simulator {
  let sim = try hub.simulator(try string(request, "udid"))
  guard sim.state == .booted else { throw TrekSimError.badState("\(sim.udid) is not booted") }
  return sim
}

func pointSizeResult(_ size: CGSize) -> [String: Any] {
  ["width": Double(size.width), "height": Double(size.height)]
}

// MARK: - screenshot

/// The screen as a PNG at its point size (one pixel per point), or narrower when `maxWidth` is smaller; the aspect
/// is kept and nothing is ever scaled up. idb scales the capture by 1/screen scale (any rotation), and a `maxWidth`
/// below that is a second, CoreGraphics scale of the small image. ~150 ms, also while a stream runs.
///
/// The scale is the main display's (`screenInfo`); an iPhone or iPad has only the one display, so the active
/// display is taken to share it.
func screenshot(_ sim: Simulator, maxWidth: Int?) async throws -> [String: Any] {
  guard let info = sim.screenInfo, info.scale > 0 else { throw TrekSimError.failed("\(sim.udid) has no screen info") }
  let scale = Double(info.scale)
  let shot = try await sim.screenshot.take(configuration: ScreenshotConfiguration(encoding: .png, scale: .factor(1 / scale)))
  let pointWidth = Int(shot.size.width.rounded()), pointHeight = Int(shot.size.height.rounded())
  guard let maxWidth, maxWidth < pointWidth else {
    return ["png": shot.imageData.base64EncodedString(), "width": pointWidth, "height": pointHeight]
  }
  guard let source = CGImageSourceCreateWithData(shot.imageData as CFData, nil),
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil), image.width > 0, image.height > 0
  else { throw TrekSimError.failed("the screenshot could not be decoded") }
  let height = max(1, Int((Double(maxWidth) * Double(image.height) / Double(image.width)).rounded()))
  let png = try encodePNG(try resized(image, width: maxWidth, height: height))
  return ["png": png.base64EncodedString(), "width": maxWidth, "height": height]
}

private func resized(_ image: CGImage, width: Int, height: Int) throws -> CGImage {
  guard let space = CGColorSpace(name: CGColorSpace.sRGB),
    let ctx = CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
  else { throw TrekSimError.failed("could not scale the screenshot") }
  ctx.interpolationQuality = .high
  ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
  guard let out = ctx.makeImage() else { throw TrekSimError.failed("could not scale the screenshot") }
  return out
}

private func encodePNG(_ image: CGImage) throws -> Data {
  let data = NSMutableData()
  guard let dest = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else {
    throw TrekSimError.failed("could not encode the screenshot")
  }
  CGImageDestinationAddImage(dest, image, nil)
  guard CGImageDestinationFinalize(dest) else { throw TrekSimError.failed("could not encode the screenshot") }
  return data as Data
}

// MARK: - describeUi

let maxUiElements = 1000
let axSettle: Double = 7

/// The frontmost app's accessibility tree, flattened depth-first to `{role, label, value, frame}` in points.
/// Elements without a usable frame are left out; at most `maxUiElements`, with `truncated` when cut. Read with the
/// host accessibility backend (no guest helper): ~3 s the first time after a boot, tens of ms after.
///
/// An accessibility read within ~2 s of a boot finishing leaves the device's accessibility service answering "no
/// frontmost application" until the next boot (iOS 27.2; 3.5 s after was fine), so a device booted less than
/// `axSettle` ago (`DeviceHub.bootedAt`, re-read after each wait, since a boot can be stamped meanwhile) is waited
/// for first, and a boot still in flight is refused. A device booted before this process saw it is taken as
/// settled.
func describeUi(_ sim: Simulator, hub: DeviceHub) async throws -> (elements: [[String: Any]], truncated: Bool) {
  while true {
    guard !hub.isBooting(sim.udid) else { throw TrekSimError.badState("\(sim.udid) is still booting") }
    guard let bootedAt = hub.bootedAt(sim.udid) else { break }
    let since = Double(DispatchTime.now().uptimeNanoseconds - bootedAt.uptimeNanoseconds) / 1e9
    guard since < axSettle else { break }
    try await Task.sleep(for: .seconds(axSettle - since))
  }
  guard sim.state == .booted else { throw TrekSimError.badState("\(sim.udid) is not booted") }
  let ax = try sim.uiAutomation(backend: .accessibility)
  let options = AccessibilityRequestOptions(format: .nested, keys: [.label, .value, .type, .role, .frameDict])
  let started = DispatchTime.now().uptimeNanoseconds
  var response: AccessibilityElementsResponse
  while true {
    do {
      response = try await ax.describe(.frontmost, options: options)
      break
    } catch AccessibilityError.noTranslationObject where DispatchTime.now().uptimeNanoseconds - started < 6_000_000_000 {
      // SpringBoard not answering yet (a fresh device's first boot takes longer to settle). Each failed read
      // waits idb's 5 s element timeout, so this tries at most twice within the server's 20 s.
      try await Task.sleep(for: .seconds(1))
    }
  }
  var out: [[String: Any]] = []
  var truncated = false
  func walk(_ el: AccessibilityDocumentElement) {
    guard !truncated else { return }
    if let f = el.frame ?? nil, let x = f.x, let y = f.y, let w = f.width, let h = f.height, w > 0, h > 0 {
      guard out.count < maxUiElements else { truncated = true; return }
      out.append([
        "role": (el.type ?? nil) ?? (el.role ?? nil) ?? "",
        "label": (el.label ?? nil) ?? "",
        "value": (el.value ?? nil).map(text(of:)) ?? "",
        "frame": ["x": x, "y": y, "width": w, "height": h],
      ])
    }
    for child in el.children ?? [] { walk(child) }
  }
  for el in response.elements.elements { walk(el) }
  return (out, truncated)
}

/// An accessibility value as text: a string as it is, anything else as JSON.
private func text(of value: AccessibilityAttributeValue) -> String {
  switch value {
  case let .string(s): return s
  case .null: return ""
  default:
    guard let data = try? JSONEncoder().encode(value), let s = String(data: data, encoding: .utf8) else { return "" }
    return s
  }
}

// MARK: - openUrl, install, launch

func openUrl(_ sim: Simulator, _ raw: String) async throws {
  guard let url = URL(string: raw), let scheme = url.scheme, !scheme.isEmpty else {
    throw TrekSimError.failed("url must be an absolute URL")
  }
  try await sim.lifecycle.open(url)
}

/// Installs the `.app` directory at `path` (the server has checked it lies inside the worktree); returns its bundle id.
func install(_ sim: Simulator, path: String) async throws -> String {
  // A trailing slash or a symlink (to a .app, or a .app-named link to something else) is judged by what it names.
  let resolved = URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath().path
  var isDirectory: ObjCBool = false
  guard resolved.hasSuffix(".app"), FileManager.default.fileExists(atPath: resolved, isDirectory: &isDirectory), isDirectory.boolValue else {
    throw TrekSimError.failed("path must be an existing .app directory")
  }
  return try await sim.application.install(atPath: resolved).bundle.identifier
}

/// Launches an installed app (brought forward if it's running, or killed and started afresh with `relaunch`).
func launch(_ sim: Simulator, bundleId: String, relaunch: Bool) async throws -> Int {
  let config = ApplicationLaunchConfiguration(
    bundleID: bundleId, bundleName: nil, arguments: [], environment: [:], waitForDebugger: false,
    launchMode: relaunch ? .relaunchIfRunning : .foregroundIfRunning)
  do {
    return Int(try await sim.application.launch(config).processIdentifier)
  } catch SimulatorApplicationLaunchError.launchingUninstalledApplication {
    throw TrekSimError.notFound("\(bundleId) is not installed")
  }
}

// MARK: - logs

/// What may go in a log predicate: process names and bundle ids, never free text.
func isLogIdentifier(_ s: String) -> Bool {
  !s.isEmpty && s.utf8.count <= 255 && s.unicodeScalars.allSatisfy { c in
    (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c == "." || c == "_" || c == "-"
  }
}

/// The installed app's executable name (its process name), from its Info.plist.
func executableName(_ sim: Simulator, bundleId: String) async throws -> String {
  let app: InstalledApplication
  do { app = try await sim.application.installed(bundleID: bundleId) } catch where isNotInstalled(error) {
    throw TrekSimError.notFound("\(bundleId) is not installed")
  }
  let plist = URL(fileURLWithPath: app.bundle.path).appendingPathComponent("Info.plist")
  let info = (try? Data(contentsOf: plist)).flatMap { try? PropertyListSerialization.propertyList(from: $0, format: nil) } as? [String: Any]
  guard let name = (info?["CFBundleExecutable"] as? String) ?? app.bundle.binary.map({ ($0.path as NSString).lastPathComponent }) else {
    throw TrekSimError.failed("\(bundleId) has no executable name")
  }
  guard isLogIdentifier(name) else { throw TrekSimError.failed("\(bundleId)'s executable “\(name)” can't be used in a log filter") }
  return name
}

/// CoreSimulator's "no application record found for that bundle identifier" (LaunchServices -10814, as ESRCH).
private func isNotInstalled(_ error: any Error) -> Bool {
  let e = error as NSError
  return (e.userInfo["lsErrorCode"] as? Int) == -10814 || (e.domain == NSPOSIXErrorDomain && e.code == Int(ESRCH))
}

/// The server's logs timeout is 30 s; stop `log show` early enough (it gets 1 s to exit, its output 2 s to drain).
let logsDeadline: TimeInterval = 24
/// Output kept while `log show` runs: the tail only (the oldest is dropped past this).
let maxLogBytes = 8 * 1024 * 1024

private struct LogShowTimedOut: Error {}

/// The device's unified log for the last `seconds`, in the compact style, optionally only `process`'s lines:
/// the runtime's own `log show` run inside the simulator. Keeps the last `lines` lines. A `log show` still running
/// at `logsDeadline` is stopped and what it wrote so far comes back, with `truncated` and `timedOut` (it writes
/// oldest first, so the newest lines are the ones missing).
func logs(_ sim: Simulator, seconds: Int, lines: Int, process: String?) async throws -> (text: String, truncated: Bool, timedOut: Bool) {
  var args = ["show", "--last", "\(seconds)s", "--style", "compact"]
  if let process {
    guard isLogIdentifier(process) else { throw TrekSimError.failed("process must be letters, digits, '.', '_' or '-'") }
    args += ["--predicate", "process == \"\(process)\""]
  }
  let sink = LogSink(limit: maxLogBytes)
  guard let op = try await sim.log.tail(arguments: args, consumer: sink) as? ProcessLogOperation else {
    throw TrekSimError.failed("log show did not start")
  }
  let logShow = op.process
  var timedOut = false
  do {
    try await withDeadline(seconds: logsDeadline, timeoutError: LogShowTimedOut()) {
      let status = try await logShow.terminationStatus
      guard ExitPolicy.mustExitZero.accepts(status) else { throw TrekSimError.failed("log show failed (\(status))") }
    }
  } catch is LogShowTimedOut {
    timedOut = true
    _ = await logShow.terminate(gracePeriod: 1)
  } catch {
    _ = await logShow.terminate(gracePeriod: 1)
    throw error
  }
  // The exit can come before the last output is read.
  for _ in 0..<40 where !sink.ended { try await Task.sleep(for: .milliseconds(50)) }
  var all = String(decoding: sink.data, as: UTF8.self).split(separator: "\n", omittingEmptySubsequences: true)
  // The compact style's column header.
  if let first = all.first, first.hasPrefix("Timestamp") { all.removeFirst() }
  let truncated = timedOut || sink.dropped || all.count > lines
  return (all.suffix(lines).joined(separator: "\n"), truncated, timedOut)
}

/// Collects a subprocess's stdout, keeping at most `limit` bytes (the newest, cut at a line start).
final class LogSink: DataConsumer, @unchecked Sendable {
  private let lock = NSLock()
  private var buffer = Data()
  private var droppedAny = false
  private var eof = false
  private let limit: Int

  init(limit: Int) { self.limit = limit }

  var consumption: DataConsumption { .synchronous }

  func consumeData(_ data: Data) {
    lock.lock(); defer { lock.unlock() }
    buffer.append(data)
    guard buffer.count > limit else { return }
    // Keep the newest half, from a line start.
    var cut = buffer.count - limit / 2
    if let nl = buffer[cut...].firstIndex(of: UInt8(ascii: "\n")) { cut = nl + 1 }
    buffer = Data(buffer[cut...])
    droppedAny = true
  }

  func consumeEndOfFile() {
    lock.lock(); eof = true; lock.unlock()
  }

  var data: Data { lock.lock(); defer { lock.unlock() }; return buffer }
  var dropped: Bool { lock.lock(); defer { lock.unlock() }; return droppedAny }
  var ended: Bool { lock.lock(); defer { lock.unlock() }; return eof }
}
