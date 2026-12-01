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
func screenshot(_ sim: Simulator, maxWidth: Int?) async throws -> [String: Any] {
  let scale = max(1, sim.screenInfo.map { Double($0.scale) } ?? 1)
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
/// frontmost application" until the next boot (iOS 27.2; 3.5 s after was fine), so a device that reached booted
/// less than `axSettle` ago is waited for first. A device booted before this process saw it is taken as settled.
func describeUi(_ sim: Simulator, bootedAt: DispatchTime?) async throws -> (elements: [[String: Any]], truncated: Bool) {
  if let bootedAt {
    let since = Double(DispatchTime.now().uptimeNanoseconds - bootedAt.uptimeNanoseconds) / 1e9
    if since < axSettle { try await Task.sleep(for: .seconds(axSettle - since)) }
  }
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
