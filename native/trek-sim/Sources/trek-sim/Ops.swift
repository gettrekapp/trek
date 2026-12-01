import Foundation
import FBControlCore
import FBSimulatorControl

func handle(_ request: Request, hub: DeviceHub, streams: StreamHub, inputs: InputHub) async {
  do {
    let result: [String: Any]
    switch request.op {
    case "list":
      result = ["devices": hub.list()]
    case "boot":
      let received = DispatchTime.now()
      let sim = try hub.simulator(try string(request, "udid"))
      switch sim.state {
      case .booted: break
      case .shutdown:
        hub.bootStarted(sim.udid)
        defer { hub.bootEnded(sim.udid) }
        try await boot(sim, started: received)
        hub.bootFinished(sim.udid)
      default: throw TrekSimError.badState("\(sim.udid) is \(stateName(sim.state))")
      }
      result = [:]
    case "shutdown":
      let sim = try hub.simulator(try string(request, "udid"))
      await streams.stopAll(udid: sim.udid)
      if sim.state != .shutdown { try await sim.power.shutdown() }
      result = [:]
    case "create":
      let source = try hub.simulator(try string(request, "fromUdid"))
      let sim = try await hub.create(like: source, name: try string(request, "name"))
      result = ["device": describe(sim)]
    case "delete":
      let sim = try hub.simulator(try string(request, "udid"))
      await streams.stopAll(udid: sim.udid)
      try await hub.delete(sim)
      hub.forget(udid: sim.udid)
      await inputs.forget(udid: sim.udid)
      result = [:]
    case "streamStart":
      let streamId = try streamIdField(request)
      let scale = try double(request, "scale", 0.5)
      guard scale > 0, scale <= 1 else { throw TrekSimError.failed("scale must be in (0, 1]") }
      let fps = try double(request, "fps", 30)
      guard fps >= 1, fps <= 60, fps == fps.rounded() else { throw TrekSimError.failed("fps must be a whole number from 1 to 60") }
      let sim = try hub.simulator(try string(request, "udid"))
      guard sim.state == .booted else { throw TrekSimError.badState("\(sim.udid) is not booted") }
      let size = try await streams.start(sim: sim, streamId: streamId, scale: scale, fps: Int(fps))
      result = ["width": size.width, "height": size.height]
    case "streamStop":
      await streams.stop(streamId: try streamIdField(request))
      result = [:]
    case "input":
      let event = try parseInputEvent(request.fields["event"])
      let sim = try hub.simulator(try string(request, "udid"))
      // `{skipped: n}` when text had characters the keyboard layout can't type (they're left out).
      let skipped = try await inputs.handle(sim: sim, event: event)
      result = skipped > 0 ? ["skipped": skipped] : [:]
    case "screenInfo":
      result = pointSizeResult(try await inputs.pointSize(try bootedSimulator(hub, request)))
    case "screenshot":
      let maxWidth = try optionalInteger(request, "maxWidth", 64...4096)
      result = try await screenshot(try bootedSimulator(hub, request), maxWidth: maxWidth)
    case "describeUi":
      let sim = try bootedSimulator(hub, request)
      let ui = try await describeUi(sim, hub: hub)
      let size = try await inputs.pointSize(sim)
      var r = pointSizeResult(size)
      r["elements"] = ui.elements
      if ui.truncated { r["truncated"] = true }
      result = r
    case "openUrl":
      let url = try string(request, "url")
      try await openUrl(try bootedSimulator(hub, request), url)
      result = [:]
    case "install":
      let path = try string(request, "path")
      result = ["bundleId": try await install(try bootedSimulator(hub, request), path: path)]
    case "launch":
      let bundleId = try identifierField(request, "bundleId")
      let relaunch = try bool(request, "relaunch", false)
      result = ["pid": try await launch(try bootedSimulator(hub, request), bundleId: bundleId, relaunch: relaunch)]
    case "logs":
      let seconds = try optionalInteger(request, "seconds", 1...600) ?? 60
      let lines = try optionalInteger(request, "lines", 1...1000) ?? 100
      let process = request.fields["process"] == nil ? nil : try identifierField(request, "process")
      let bundleId = request.fields["bundleId"] == nil ? nil : try identifierField(request, "bundleId")
      if process != nil, bundleId != nil { throw TrekSimError.failed("give process or bundleId, not both") }
      let sim = try bootedSimulator(hub, request)
      let name = try await bundleId.asyncMap { try await executableName(sim, bundleId: $0) } ?? process
      let out = try await logs(sim, seconds: seconds, lines: lines, process: name)
      var r: [String: Any] = ["text": out.text, "truncated": out.truncated]
      if out.timedOut { r["timedOut"] = true }
      result = r
    case "keyFrame":
      try await streams.requestKeyFrame(streamId: try streamIdField(request))
      result = [:]
    default:
      throw TrekSimError.failed("unknown op \(request.op)")
    }
    FrameWriter.shared.json(["id": request.id, "ok": true, "result": result])
  } catch let e as TrekSimError {
    FrameWriter.shared.json(["id": request.id, "ok": false, "error": ["code": e.code, "message": e.description]])
  } catch let e as SimulatorStateError {
    FrameWriter.shared.json(["id": request.id, "ok": false, "error": ["code": "BAD_STATE", "message": e.localizedDescription]])
  } catch {
    FrameWriter.shared.json(["id": request.id, "ok": false, "error": ["code": "FAILED", "message": String(describing: error)]])
  }
}

func string(_ r: Request, _ k: String) throws -> String {
  guard let v = r.fields[k] as? String, !v.isEmpty else { throw TrekSimError.failed("\(k) is required") }
  return v
}

func streamIdField(_ r: Request) throws -> UInt32 {
  guard let v = integerField(r.fields["streamId"]), let id = UInt32(exactly: v) else {
    throw TrekSimError.failed("streamId must be an integer from 0 to 4294967295")
  }
  return id
}

/// A process name or bundle id: letters, digits, '.', '_' and '-' only (it may go in a log predicate).
func identifierField(_ r: Request, _ k: String) throws -> String {
  let v = try string(r, k)
  guard isLogIdentifier(v) else { throw TrekSimError.failed("\(k) must be letters, digits, '.', '_' or '-'") }
  return v
}

/// A boolean field, or `d` when absent; anything else present is an error.
func bool(_ r: Request, _ k: String, _ d: Bool) throws -> Bool {
  guard let raw = r.fields[k] else { return d }
  guard let n = raw as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { throw TrekSimError.failed("\(k) must be true or false") }
  return n.boolValue
}

extension Optional {
  func asyncMap<T>(_ f: (Wrapped) async throws -> T) async rethrows -> T? {
    guard let v = self else { return nil }
    return try await f(v)
  }
}

/// A whole-number field in `range`, or nil when absent; anything else present is an error.
func optionalInteger(_ r: Request, _ k: String, _ range: ClosedRange<Int>) throws -> Int? {
  guard let raw = r.fields[k] else { return nil }
  guard let v = integerField(raw), range.contains(v) else {
    throw TrekSimError.failed("\(k) must be a whole number from \(range.lowerBound) to \(range.upperBound)")
  }
  return v
}

/// A number field, or `d` when absent; anything else present is an error.
func double(_ r: Request, _ k: String, _ d: Double) throws -> Double {
  guard let raw = r.fields[k] else { return d }
  guard let n = raw as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else {
    throw TrekSimError.failed("\(k) must be a number")
  }
  return n.doubleValue
}

/// The server's boot timeout is 180 s; the whole boot (CoreSimulator's boot, reaching `booted`, then usable) gets
/// one budget a little under it, so the reply says why.
let bootBudget: TimeInterval = 170

/// Boots without `.verifyUsable` (that wait has no deadline), racing idb's boot against the budget, then waits for
/// usable with what's left of it. `started` is when the boot request arrived.
func boot(_ sim: Simulator, started: DispatchTime) async throws {
  let elapsed = { Double(DispatchTime.now().uptimeNanoseconds - started.uptimeNanoseconds) / 1e9 }
  let budgetError = TrekSimError.failed("\(sim.udid) did not boot in \(Int(bootBudget)) s")
  try await withDeadline(seconds: bootBudget - elapsed(), timeoutError: budgetError) {
    try await sim.lifecycle.boot(SimulatorBootConfiguration(options: [], environment: [:]))
  }
  do {
    try await sim.lifecycle.resolveUsable(
      deadline: PollDeadline(timeout: max(1, bootBudget - elapsed()), waitingFor: "\(sim.udid) to be usable"))
  } catch is PollTimeoutError {
    throw budgetError
  }
}

/// Runs `body`, throwing `timeoutError` if it hasn't finished in `seconds`. Unlike a task group this doesn't wait
/// for a body that ignores cancellation: the body is cancelled and left to finish in the background.
func withDeadline(seconds: TimeInterval, timeoutError: any Error, _ body: @escaping @Sendable () async throws -> Void) async throws {
  let once = OneShot()
  try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
    let work = Task {
      do { try await body(); once.run { continuation.resume() } }
      catch { once.run { continuation.resume(throwing: error) } }
    }
    Task {
      try? await Task.sleep(for: .seconds(max(0, seconds)))
      once.run {
        work.cancel()
        continuation.resume(throwing: timeoutError)
      }
    }
  }
}

/// Runs the first closure given to `run` and ignores the rest.
final class OneShot: @unchecked Sendable {
  private let lock = NSLock()
  private var done = false
  func run(_ action: () -> Void) {
    lock.lock()
    let first = !done
    done = true
    lock.unlock()
    if first { action() }
  }
}
