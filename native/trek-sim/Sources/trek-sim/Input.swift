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
  /// A whole tap: down, a short hold, up, in one HID send (S4, agents), so slow ops can't stretch it to a long press.
  case tap(x: Double, y: Double)
  case key(down: Bool, usage: UInt32)
  /// `settle`: wait for the guest to take the keys before replying (agents look right after); the column doesn't.
  case text(String, settle: Bool)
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
  case "tap":
    return .tap(x: try unit("x"), y: try unit("y"))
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
    return .text(text, settle: o["settle"] as? Bool ?? false)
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

/// How long one input op may run before it fails with "input timed out". The first HID connect after a boot can
/// take ~40 s, as can typing 4096 characters; the server's timeout for `input` is a little longer.
let inputDeadline: TimeInterval = 50

/// How long a `tap` holds the finger down: well under iOS's long press (~500 ms).
let tapHold: TimeInterval = 0.05

/// A device that gets input with no stream open is kept ready for input (as a stream does) until this long after its
/// last input, so back-to-back agent ops don't each pay for a HID connect and an XPC read of the screen size.
let idleHoldSeconds: Double = 60

private struct InputTimedOut: Error {}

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
    /// Where the finger went down or last moved, in points, so an up can be sent there when the size can't be read.
    var lastTouch: CGPoint?
    /// The last op queued for this device; the next one waits for it.
    var tail: Task<Void, Never>?
    /// Whether input holds one of the device's prepares (counted in `streams`), until `idleHoldSeconds` after the
    /// last input; `idleGeneration` tells the latest timer apart from ones it replaced.
    var idleHold = false
    var idleTimer: Task<Void, Never>?
    var idleGeneration = 0
  }
  private var devices: [String: Device] = [:]
  private let logger: any ControlCoreLogger
  private var listener: GeometryListener?

  init(logger: any ControlCoreLogger) { self.logger = logger }

  func setGeometryListener(_ l: @escaping GeometryListener) { listener = l }

  /// Gets a device ready for input when a stream starts: connects HID in the background (the first connect can
  /// take tens of seconds), turns the hardware keyboard on, and follows the display geometry. Returns the geometry
  /// already known, if any.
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
      // Memoized by idb, so an input op that connects meanwhile shares this connect.
      Task {
        do { _ = try await sim.hid.connect() } catch { logger.log("\(udid) HID warm-up: \(error)") }
      }
      // Hardware keyboard on: a persistent per-device setting (it outlives Trek and hides the software keyboard),
      // so key presses and typed text go to the focused field. Queued like an input op, so text sent right after
      // streamStart can't race it.
      _ = enqueue(udid: udid) {
        do { try await sim.preferences.apply(.hardwareKeyboard(true)) } catch { logError("\(udid) hardware keyboard: \(error)") }
      }
    }
    return d.geometry
  }

  /// Undoes one `prepare`. When no stream needs the device's geometry any more the follower stops (input then
  /// reads the size once per touch).
  func release(udid: String) {
    guard var d = devices[udid] else { return }
    d.streams = max(0, d.streams - 1)
    devices[udid] = d
    guard d.streams == 0 else { return }
    devices[udid]?.follower?.cancel()
    devices[udid]?.follower = nil
    devices[udid]?.geometry = nil
  }

  /// The device left `booted`: idb has dropped its HID connection, and any finger is gone with it. The FIFO starts
  /// afresh, so an op still hung on the old boot can't hold up the next boot's ops.
  func deviceLeftBooted(udid: String) {
    guard var d = devices[udid] else { return }
    d.follower?.cancel()
    d.follower = nil
    d.geometry = nil
    d.fingerDown = false
    d.lastTouch = nil
    d.prepared = false
    d.tail = nil
    if d.idleHold {
      d.idleHold = false
      d.idleTimer?.cancel()
      d.idleTimer = nil
      d.streams = max(0, d.streams - 1)
    }
    devices[udid] = d
  }

  /// The device was deleted: stop its follower and drop everything kept for it.
  func forget(udid: String) {
    devices[udid]?.follower?.cancel()
    devices[udid]?.idleTimer?.cancel()
    devices[udid] = nil
  }

  /// Keeps a booted device prepared for input until `idleHoldSeconds` after this input (one prepare, however many
  /// inputs; streams starting and stopping meanwhile hold and release their own).
  private func holdWarm(_ sim: Simulator) {
    let udid = sim.udid
    guard sim.state == .booted else { return }
    if devices[udid]?.idleHold != true {
      _ = prepare(sim: sim)
      devices[udid]?.idleHold = true
    }
    devices[udid]?.idleTimer?.cancel()
    let generation = (devices[udid]?.idleGeneration ?? 0) + 1
    devices[udid]?.idleGeneration = generation
    devices[udid]?.idleTimer = Task { [weak self] in
      try? await Task.sleep(for: .seconds(idleHoldSeconds))
      guard !Task.isCancelled else { return }
      await self?.endIdleHold(udid: udid, generation: generation)
    }
  }

  private func endIdleHold(udid: String, generation: Int) {
    guard let d = devices[udid], d.idleHold, d.idleGeneration == generation else { return }
    devices[udid]?.idleHold = false
    devices[udid]?.idleTimer = nil
    release(udid: udid)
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

  /// Runs `work` after the device's earlier ops, within `inputDeadline`. Ops for one device run strictly in the
  /// order they reach the actor. Requests each run in their own Task (main.swift), so two sent at once could reach
  /// it in either order: the FIFO relies on the server keeping one input request in flight per device.
  private func enqueue(udid: String, _ work: @escaping @Sendable () async throws -> Void) -> Task<Void, any Error> {
    let previous = devices[udid]?.tail
    let op = Task {
      await previous?.value
      do {
        // withDeadline doesn't wait for work that ignores cancellation, so a hung op can't wedge the FIFO.
        try await withDeadline(seconds: inputDeadline, timeoutError: InputTimedOut(), work)
      } catch is InputTimedOut {
        throw TrekSimError.failed("input timed out")
      }
    }
    devices[udid, default: Device()].tail = Task { _ = try? await op.value }
    return op
  }

  /// Queues `event` behind the device's earlier ops and waits for it. Returns how many characters of a text op the
  /// keyboard layout couldn't type (0 otherwise).
  func handle(sim: Simulator, event: InputEvent) async throws -> Int {
    let skipped = SkipCount()
    holdWarm(sim)
    let op = enqueue(udid: sim.udid) { try await self.perform(sim: sim, event: event, skipped: skipped) }
    do {
      try await op.value
      return skipped.value
    } catch let e as TrekSimError { throw e } catch let e as SimulatorStateError { throw e } catch {
      throw TrekSimError.failed((error as? any LocalizedError)?.errorDescription ?? String(describing: error))
    }
  }

  private func perform(sim: Simulator, event: InputEvent, skipped: SkipCount) async throws {
    let udid = sim.udid
    guard sim.state == .booted else { throw TrekSimError.notFound("\(udid) is not booted") }
    switch event {
    case let .touch(phase, x, y):
      let finger = devices[udid]?.fingerDown ?? false
      // A move without a finger down (its down failed, or the device rebooted mid-drag) is dropped rather than
      // starting a touch halfway through a drag; an up without one has nothing to lift.
      if phase != .down, !finger { return }
      if phase == .up {
        devices[udid]?.fingerDown = false
        let last = devices[udid]?.lastTouch
        let point: CGPoint
        if let size = try? await pointSize(sim) {
          point = CGPoint(x: x * size.width, y: y * size.height)
        } else if let last {
          point = last
        } else {
          throw TrekSimError.failed("\(udid) has no screen size")
        }
        try await send(sim, .touch(direction: .up, x: point.x, y: point.y), retry: false)
        return
      }
      let size = try await pointSize(sim)
      let point = CGPoint(x: x * size.width, y: y * size.height)
      // A move is another down at the new point; a down while one is down moves it. Only a fresh down is safe to
      // resend: idb lifts a failed operation's contacts, so a resent move would start a new touch (a stray tap).
      do {
        try await send(sim, .touch(direction: .down, x: point.x, y: point.y), retry: !finger)
      } catch {
        // A cancelled (timed-out) op writes no state: later ops own it now.
        if !Task.isCancelled { devices[udid]?.fingerDown = false }
        throw error
      }
      if Task.isCancelled {
        // The deadline passed while the down was sent, so its op has already failed and the viewer won't send an up
        // for it: lift the finger here, best effort, and leave the state to later ops. Sent from a fresh Task, which
        // isn't cancelled: idb checks cancellation before sending.
        await Task { try? await self.send(sim, .touch(direction: .up, x: point.x, y: point.y), retry: false) }.value
        return
      }
      // The device may have left booted (and its finger been forgotten) while the down was sent.
      guard sim.state == .booted else { return }
      devices[udid, default: Device()].fingerDown = true
      devices[udid]?.lastTouch = point
    case let .tap(x, y):
      // Never over a finger that's down (the person's drag): the server's queue keeps one finger per device.
      if devices[udid]?.fingerDown == true { throw TrekSimError.badState("\(udid) has a finger down") }
      let size = try await pointSize(sim)
      let px = x * size.width, py = y * size.height
      // Never resent: a resent tap is two taps.
      try await send(sim, .composite([
        .touch(direction: .down, x: px, y: py), .delay(tapHold), .touch(direction: .up, x: px, y: py),
      ]), retry: false)
    case let .key(down, usage):
      try await send(sim, .keyboard(direction: down ? .down : .up, keyCode: usage), retry: true)
    case let .text(text, settle):
      let (typing, untypable) = try await typableRuns(sim, text)
      skipped.value = untypable
      // One send for every run, never resent: a failure partway through would type the start twice.
      if !typing.isEmpty { try await send(sim, .composite(typing), retry: false, drain: settle ? .perEvent : .onClose) }
    case let .button(b):
      // Never resent: a home press repeated opens the app switcher.
      switch b {
      case .home: try await send(sim, .shortButtonPress(.homeButton), retry: false)
      case .side: try await send(sim, .shortButtonPress(.sideButton), retry: false)
      case .siri: try await send(sim, .shortButtonPress(.siri), retry: false)
      case .volumeUp: try await send(sim, .shortButtonPress(.volumeUp), retry: false)
      case .volumeDown: try await send(sim, .shortButtonPress(.volumeDown), retry: false)
      // The side button, as on the hardware: idb's purple lock event does nothing on iOS 27.
      case .lock: try await send(sim, .shortButtonPress(.sideButton), retry: false)
      case .shake: try await sim.hardware.shake()
      }
    case let .rotate(to):
      try await sim.orientation.set(to)
    }
  }

  /// The key presses for `text`, skipping the characters the keyboard layout can't type (emoji, say): each failure's
  /// offset splits the text into the run before it, which is typed, and that character, which is skipped. Only builds
  /// events; nothing is sent. Returns the events and how many characters were skipped.
  private func typableRuns(_ sim: Simulator, _ text: String) async throws -> ([SimulatorHIDEvent], Int) {
    // idb counts the offset in characters of the text's NFC form.
    let chars = Array(text.precomposedStringWithCanonicalMapping)
    var events: [SimulatorHIDEvent] = []
    var skipped = 0
    var start = 0
    // Read from the first failure (the active hardware layout's name), so later runs skip idb's ~1 s layout read.
    var layout: SimulatorKeyboardLayout?
    while start < chars.count {
      var end = chars.count
      while true {
        do {
          events.append(try await sim.keyboard.typingEvent(for: String(chars[start..<end]), layout: layout))
          start = end
          break
        } catch let SimulatorHIDError.characterNotOnKeyboardLayout(offset, name) {
          if layout == nil { layout = SimulatorKeyboardLayout(name: name) }
          let bad = start + min(max(offset, 0), end - start - 1)
          if bad == start {
            skipped += 1
            start += 1
            break
          }
          end = bad // type the run before it, then come back to it
        }
      }
    }
    return (events, skipped)
  }

  /// The active display's interface size in points (rotation-aware): the followed geometry, else a one-off read,
  /// else the screen's pixels over its scale (portrait). A follower runs only while a stream holds the device (so
  /// none outlives the last stream); a one-off read is never stored, so it can't stop the follower's first value
  /// from reaching the streams.
  func pointSize(_ sim: Simulator) async throws -> CGSize {
    let udid = sim.udid
    if let d = devices[udid], d.streams > 0, d.follower == nil { devices[udid]?.follower = follow(sim) }
    if let g = devices[udid]?.geometry { return g.pointSize }
    if let g = try? await sim.displays.configuration().activeGeometry() { return g.pointSize }
    guard let screen = sim.screenInfo, screen.scale > 0 else { throw TrekSimError.failed("\(udid) has no screen info") }
    return CGSize(width: Double(screen.widthPixels) / Double(screen.scale), height: Double(screen.heightPixels) / Double(screen.scale))
  }

  /// Sends one event on the shared HID connection, by default without waiting for the guest to drain it (a
  /// per-event drain sleeps 80 ms). idb drops the connection on device state changes, so it's fetched per op (memoized, cheap when
  /// warm); a failed connect isn't retried. A send that fails because the connection broke drops the connection,
  /// and is resent once on a fresh one when `retry` says resending can't repeat what already reached the guest.
  private func send(_ sim: Simulator, _ event: SimulatorHIDEvent, retry: Bool, drain: SimulatorHIDDrain = .onClose) async throws {
    let hid = try await sim.hid.connect()
    do {
      try await hid.send(event: event, logger: logger, drain: drain)
    } catch where isConnectionError(error) {
      logger.log("\(sim.udid) HID connection broke\(retry ? ", resending" : ""): \(error)")
      await sim.hid.disconnect()
      guard retry else { throw error }
      try await sim.hid.connect().send(event: event, logger: logger, drain: drain)
    }
  }
}

/// How many characters a text op skipped; written by the op, read by `handle` once the op has finished.
final class SkipCount: @unchecked Sendable {
  private let lock = NSLock()
  private var n = 0
  var value: Int {
    get { lock.lock(); defer { lock.unlock() }; return n }
    set { lock.lock(); n = newValue; lock.unlock() }
  }
}

/// Whether a HID send failed because its connection to the guest broke (worth a fresh connection), rather than
/// for the event itself or the display (e.g. `SimulatorDisplayError.changed`).
func isConnectionError(_ error: any Error) -> Bool {
  guard let e = error as? SimulatorHIDError else { return false }
  switch e {
  case .clientDisposed, .dtuhidGestureInterrupted, .dtuhidConnectionInvalidated, .dtuhidUnresponsive,
    .dtuhidConnectionFailed, .dtuhidServiceUnavailable, .purpleWorkspacePortUnavailable, .machSendFailed:
    return true
  case let .cleanupFailed(cause, _):
    return isConnectionError(cause)
  default:
    return false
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
