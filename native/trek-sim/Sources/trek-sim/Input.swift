// The `input` op (iOS Simulator S2): touch, keys, text, buttons and rotation for a booted device, plus the per-device
// display geometry that maps the viewer's frame fractions to points and tells streams when rotation resizes them.
import CoreGraphics
import Foundation
import FBControlCore
import FBSimulatorControl
import FBSimulatorServices

/// One viewer input, validated with the same rules as plugins/sim/shared/input.ts.
enum InputEvent: Sendable {
  enum Phase: String, Sendable { case down, move, up }
  enum Button: String, Sendable { case home, lock, side, siri, volumeUp, volumeDown, shake }
  case touch(Phase, x: Double, y: Double)
  case key(down: Bool, usage: UInt32)
  case text(String)
  case button(Button)
  case rotate(SimulatorDeviceOrientation)
}

let maxInputText = 4096
private let inputOrientations: [String: SimulatorDeviceOrientation] = [
  "portrait": .portrait, "portraitUpsideDown": .portraitUpsideDown,
  "landscapeLeft": .landscapeLeft, "landscapeRight": .landscapeRight,
]

func parseInputEvent(_ raw: Any?) throws -> InputEvent {
  guard let o = raw as? [String: Any] else { throw TrekSimError.failed("event must be an object") }
  let bad = { (what: String) in TrekSimError.failed("event: \(what)") }
  func unit(_ k: String) throws -> Double {
    guard let n = o[k] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite,
      n.doubleValue >= 0, n.doubleValue <= 1
    else { throw bad("\(k) must be a number from 0 to 1") }
    return n.doubleValue
  }
  switch o["t"] as? String {
  case "touch":
    guard let p = (o["phase"] as? String).flatMap(InputEvent.Phase.init(rawValue:)) else {
      throw bad("phase must be down, move or up")
    }
    return .touch(p, x: try unit("x"), y: try unit("y"))
  case "key":
    let dir = o["dir"] as? String
    guard dir == "down" || dir == "up" else { throw bad("dir must be down or up") }
    guard let usage = integerField(o["usage"]), usage >= 0x04, usage <= 0xE7 else {
      throw bad("usage must be an integer from 4 to 231")
    }
    return .key(down: dir == "down", usage: UInt32(usage))
  case "text":
    // Counted in UTF-16 units, as JavaScript's String length is.
    guard let text = o["text"] as? String, text.utf16.count >= 1, text.utf16.count <= maxInputText else {
      throw bad("text must be 1 to \(maxInputText) characters")
    }
    return .text(text)
  case "button":
    guard let b = (o["name"] as? String).flatMap(InputEvent.Button.init(rawValue:)) else {
      throw bad("unknown button")
    }
    return .button(b)
  case "rotate":
    guard let to = (o["to"] as? String).flatMap({ inputOrientations[$0] }) else { throw bad("unknown orientation") }
    return .rotate(to)
  default:
    throw bad("unknown t")
  }
}

/// Called, in order, with each new settled geometry of a device's active display.
typealias GeometryListener = @Sendable (_ udid: String, _ geometry: SimulatorDisplayGeometry) async -> Void

/// Per device: a warm HID connection, a follower of the display configuration (the rotation-aware point size), the
/// finger state, and a FIFO so one device's ops never interleave while different devices' ops run in parallel.
actor InputHub {
  private struct Device {
    var prepared = false
    /// Streams of this device that hold a prepare; the follower stops when the last one releases.
    var streams = 0
    var follower: Task<Void, Never>?
    var geometry: SimulatorDisplayGeometry?
    var fingerDown = false
    /// The last op queued for this device; the next one waits for it.
    var tail: Task<Void, Never>?
  }
  private var devices: [String: Device] = [:]
  private let logger: any ControlCoreLogger
  private var listener: GeometryListener?

  init(logger: any ControlCoreLogger) { self.logger = logger }

  func setGeometryListener(_ l: @escaping GeometryListener) { listener = l }

  /// Gets a device ready for input when a stream starts: connects HID in the background (the first connect can
  /// take tens of seconds), turns the hardware keyboard on (so key presses reach the focused field instead of the
  /// software keyboard), and follows the display geometry. Returns the geometry already known, if any.
  func prepare(sim: Simulator) -> SimulatorDisplayGeometry? {
    let udid = sim.udid
    var d = devices[udid] ?? Device()
    if d.follower == nil { d.follower = follow(sim) }
    d.streams += 1
    let first = !d.prepared
    d.prepared = true
    devices[udid] = d
    if first {
      let logger = logger
      Task {
        do { _ = try await sim.hid.connect() } catch { logger.log("\(udid) HID warm-up: \(error)") }
        do { try await sim.preferences.apply(.hardwareKeyboard(true)) } catch { logError("\(udid) hardware keyboard: \(error)") }
      }
    }
    return d.geometry
  }

  /// Undoes one `prepare`. When no stream needs the device's geometry any more the follower stops (input restarts
  /// it if it needs one).
  func release(udid: String) {
    guard var d = devices[udid] else { return }
    d.streams = max(0, d.streams - 1)
    devices[udid] = d
    guard d.streams == 0 else { return }
    devices[udid]?.follower?.cancel()
    devices[udid]?.follower = nil
    devices[udid]?.geometry = nil
  }

  /// The device left `booted`: idb has dropped its HID connection, and any finger is gone with it.
  func deviceLeftBooted(udid: String) {
    guard var d = devices[udid] else { return }
    d.follower?.cancel()
    d.follower = nil
    d.geometry = nil
    d.fingerDown = false
    d.prepared = false
    devices[udid] = d
  }

  private func follow(_ sim: Simulator) -> Task<Void, Never> {
    let udid = sim.udid
    let configurations = sim.displays.configurations()
    return Task { [weak self] in
      for await config in configurations {
        // `.transitioning` and unresolved configurations throw; wait for the next settled one.
        guard let g = try? config.activeGeometry() else { continue }
        guard let self, let listener = await self.observed(udid: udid, geometry: g) else { continue }
        await listener(udid, g)
      }
    }
  }

  /// Stores a geometry; returns the listener to call when it changed.
  private func observed(udid: String, geometry: SimulatorDisplayGeometry) -> GeometryListener? {
    guard devices[udid]?.follower != nil, devices[udid]?.geometry != geometry else { return nil }
    devices[udid]?.geometry = geometry
    return listener
  }

  /// Queues `event` behind the device's earlier ops and waits for it.
  func handle(sim: Simulator, event: InputEvent) async throws {
    let udid = sim.udid
    let previous = devices[udid]?.tail
    let op = Task {
      await previous?.value
      try await self.perform(sim: sim, event: event)
    }
    devices[udid, default: Device()].tail = Task { _ = try? await op.value }
    do { try await op.value } catch let e as TrekSimError { throw e } catch {
      throw TrekSimError.failed((error as? any LocalizedError)?.errorDescription ?? String(describing: error))
    }
  }

  private func perform(sim: Simulator, event: InputEvent) async throws {
    let udid = sim.udid
    guard sim.state == .booted else { throw TrekSimError.notFound("\(udid) is not booted") }
    switch event {
    case let .touch(phase, x, y):
      let finger = devices[udid]?.fingerDown ?? false
      // A move without a finger down (its down failed, or the device rebooted mid-drag) is dropped rather than
      // starting a touch halfway through a drag; an up without one has nothing to lift.
      if phase != .down, !finger { return }
      let size = try await pointSize(sim)
      let px = x * size.width, py = y * size.height
      if phase == .up {
        devices[udid]?.fingerDown = false
        try await send(sim, .touch(direction: .up, x: px, y: py))
      } else {
        // A move is another down at the new point; a down while one is down moves it.
        do {
          try await send(sim, .touch(direction: .down, x: px, y: py))
          devices[udid, default: Device()].fingerDown = true
        } catch {
          // idb lifts a failed operation's contacts.
          devices[udid]?.fingerDown = false
          throw error
        }
      }
    case let .key(down, usage):
      try await send(sim, .keyboard(direction: down ? .down : .up, keyCode: usage))
    case let .text(text):
      let typing: SimulatorHIDEvent
      do { typing = try await sim.keyboard.typingEvent(for: text, layout: nil) } catch let SimulatorHIDError
        .characterNotOnKeyboardLayout(offset, layout)
      {
        throw TrekSimError.badState("can't type character \(offset + 1) on the \(layout) keyboard layout")
      }
      try await send(sim, typing)
    case let .button(b):
      switch b {
      case .home: try await send(sim, .shortButtonPress(.homeButton))
      case .side: try await send(sim, .shortButtonPress(.sideButton))
      case .siri: try await send(sim, .shortButtonPress(.siri))
      case .volumeUp: try await send(sim, .shortButtonPress(.volumeUp))
      case .volumeDown: try await send(sim, .shortButtonPress(.volumeDown))
      case .lock: try await sim.hardware.lock()
      case .shake: try await sim.hardware.shake()
      }
    case let .rotate(to):
      try await sim.orientation.set(to)
    }
  }

  /// The active display's interface size in points (rotation-aware): the followed geometry, else a fresh read,
  /// else the screen's pixels over its scale (portrait).
  private func pointSize(_ sim: Simulator) async throws -> CGSize {
    let udid = sim.udid
    if devices[udid]?.follower == nil { devices[udid, default: Device()].follower = follow(sim) }
    if let g = devices[udid]?.geometry { return g.pointSize }
    if let g = try? await sim.displays.configuration().activeGeometry() {
      if devices[udid]?.geometry == nil { devices[udid]?.geometry = g }
      return g.pointSize
    }
    guard let screen = sim.screenInfo, screen.scale > 0 else { throw TrekSimError.failed("\(udid) has no screen info") }
    return CGSize(width: Double(screen.widthPixels) / Double(screen.scale), height: Double(screen.heightPixels) / Double(screen.scale))
  }

  /// Sends one event on the shared HID connection without waiting for the guest to drain it (a per-event drain
  /// sleeps 80 ms). idb drops the connection on device state changes, so it's fetched per op (memoized, cheap when
  /// warm); a failed send is retried once on a fresh connection.
  private func send(_ sim: Simulator, _ event: SimulatorHIDEvent) async throws {
    do {
      try await sim.hid.connect().send(event: event, logger: logger, drain: .onClose)
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      logger.log("\(sim.udid) HID send failed, reconnecting: \(error)")
      await sim.hid.disconnect()
      try await sim.hid.connect().send(event: event, logger: logger, drain: .onClose)
    }
  }
}

/// The encoded size of a stream at `scale` showing a display of geometry `g`: idb rotates the panel's surface to the
/// interface's orientation, then sizes the encoder as `outputSize` does.
func encodedSize(_ g: SimulatorDisplayGeometry, scale: Double) -> (width: Int, height: Int) {
  let s = g.surfacePixelSize
  let w = Int(s.width), h = Int(s.height)
  return g.rotation.isQuarterTurn
    ? outputSize(widthPixels: h, heightPixels: w, scale: scale)
    : outputSize(widthPixels: w, heightPixels: h, scale: scale)
}
