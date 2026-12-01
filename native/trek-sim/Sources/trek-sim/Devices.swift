@unsafe @preconcurrency import CoreSimulator
import Foundation
import FBControlCore
import FBSimulatorControl

/// One bootstrap per process (it loads CoreSimulator and opens the default device set). A class rather than an actor:
/// idb's `SimulatorSet` hands out the same `Simulator` (itself `@unchecked Sendable`) from any thread, and the ops
/// here only read it, so an actor would only add hops.
final class DeviceHub: @unchecked Sendable {
  let control: SimulatorControlBootstrap
  let logger: any ControlCoreLogger
  private let stateEvents = StateEvents()

  init(logger: any ControlCoreLogger) throws {
    self.logger = logger
    try SimulatorControlFrameworkLoader.essentialFrameworks.loadPrivateFrameworks(logger)
    try SimulatorControlFrameworkLoader.xcodeFrameworks.loadPrivateFrameworks(logger)
    control = try SimulatorControlBootstrap(configuration: SimulatorControlConfiguration(deviceSetPath: nil, logger: logger))
  }

  /// idb's registry holds each `Simulator` weakly, and its HID connection and command cache hang off it: with
  /// nothing else holding it (no stream), every op got a fresh one and paid a new HID connect (0.6–3.5 s), which
  /// stretched a down→up into a long press. Kept here until the device is deleted.
  private let retainLock = NSLock()
  private var retained: [String: Simulator] = [:]

  func simulator(_ udid: String) throws -> Simulator {
    guard let sim = control.set.simulator(withUDID: udid) else { throw TrekSimError.notFound("no simulator \(udid)") }
    retainLock.lock()
    retained[sim.udid] = sim
    retainLock.unlock()
    return sim
  }

  func list() -> [[String: Any]] {
    control.set.allSimulators.map(describe)
  }

  /// A new shut-down device with `source`'s device type and runtime, named `name` (S3: a worktree's own simulator).
  /// CoreSimulator can't clone a booted device (code 405), and the project device usually is, so it's made fresh.
  /// idb's `SimulatorSet.createSimulator` can't take a name, so this calls CoreSimulator directly.
  func create(like source: Simulator, name: String) async throws -> Simulator {
    let set = control.set
    let deviceType = source.device.deviceType
    let runtime = source.device.runtime
    let made: SimDevice = try await withCheckedThrowingContinuation { (c: CheckedContinuation<SimDevice, any Error>) in
      set.deviceSet.createDeviceAsync(withType: deviceType, runtime: runtime, name: name, completionQueue: set.asyncQueue) { error, device in
        if let device { c.resume(returning: device) } else { c.resume(throwing: error ?? TrekSimError.failed("CoreSimulator made no device")) }
      }
    }
    let udid = made.udid.uuidString
    for _ in 0..<50 {
      if let sim = set.simulator(withUDID: udid) { return sim }
      try await Task.sleep(for: .milliseconds(100))
    }
    // Don't leave a named device behind that nothing will reach: best effort, the error below is what matters.
    try? await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, any Error>) in
      set.deviceSet.deleteDeviceAsync(made, completionQueue: set.asyncQueue) { error in
        if let error { c.resume(throwing: error) } else { c.resume() }
      }
    }
    throw TrekSimError.failed("the new device \(udid) did not appear in the device set (deleted it)")
  }

  /// Shuts `sim` down and deletes it (idb's `SimulatorSet.delete` shuts down first, then waits for it to leave the set).
  func delete(_ sim: Simulator) async throws {
    try await control.set.delete(sim)
  }

  /// When this process saw `udid` become booted, or its `boot` op finish (usable can come well after booted),
  /// whichever is later; nil when it was booted before this process saw it (or isn't booted).
  func bootedAt(_ udid: String) -> DispatchTime? {
    stateEvents.bootedAt(udid)
  }

  /// The `boot` op finished: the device is usable now.
  func bootFinished(_ udid: String) {
    stateEvents.bootFinished(udid)
  }

  /// A `boot` op for `udid` started / ended (ended runs whether it succeeded or not).
  func bootStarted(_ udid: String) { stateEvents.bootStarted(udid) }
  func bootEnded(_ udid: String) { stateEvents.bootEnded(udid) }

  /// Whether a `boot` op for `udid` is in flight.
  func isBooting(_ udid: String) -> Bool { stateEvents.isBooting(udid) }

  /// Drops what the state events remember about a deleted device (idb never reports a removal, see StateEvents).
  func forget(udid: String) {
    stateEvents.forget(udid)
    retainLock.lock()
    retained[udid] = nil
    retainLock.unlock()
  }

  /// Device state events come from idb's set delegate: `SimulatorSet` registers a CoreSimulator notifier for every
  /// device state change and calls `targetUpdated` on the main queue. The set holds the delegate weakly, so the hub
  /// keeps it. Each state is sent once per change (the delegate can repeat). A device leaving `booted` (shut down
  /// inside or outside Trek) ends its streams: idb's stream never ends on its own, it would keep encoding the
  /// last surface.
  func startStateEvents(streams: StreamHub, inputs: InputHub) {
    stateEvents.streams = streams
    stateEvents.inputs = inputs
    stateEvents.seed(control.set.allSimulators)
    control.set.delegate = stateEvents
  }
}

private final class StateEvents: TargetSetDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var last: [String: String] = [:]
  private var booted: [String: DispatchTime] = [:]
  private var booting: [String: Int] = [:]
  var streams: StreamHub?
  var inputs: InputHub?

  func seed(_ sims: [Simulator]) {
    lock.lock(); defer { lock.unlock() }
    for sim in sims { last[sim.udid] = stateName(sim.state) }
  }

  private func report(_ target: any TargetInfo) {
    guard let sim = target as? Simulator else { return }
    let state = stateName(sim.state)
    lock.lock()
    let previous = last[sim.udid]
    last[sim.udid] = state
    if previous != state { booted[sim.udid] = state == "booted" ? .now() : nil }
    lock.unlock()
    guard previous != state else { return }
    sendEvent("deviceState", ["udid": sim.udid, "state": state])
    if state != "booted" {
      let udid = sim.udid
      // Idempotent with shutdown's own stopAll: stop removes a stream's id before anything else.
      if let streams { Task { await streams.stopAll(udid: udid) } }
      if let inputs { Task { await inputs.deviceLeftBooted(udid: udid) } }
    }
  }

  func forget(_ udid: String) {
    lock.lock(); last[udid] = nil; booted[udid] = nil; lock.unlock()
  }

  func bootedAt(_ udid: String) -> DispatchTime? {
    lock.lock(); defer { lock.unlock() }
    return booted[udid]
  }

  func bootFinished(_ udid: String) {
    lock.lock(); booted[udid] = .now(); lock.unlock()
  }

  func bootStarted(_ udid: String) {
    lock.lock(); booting[udid, default: 0] += 1; lock.unlock()
  }

  func bootEnded(_ udid: String) {
    lock.lock(); defer { lock.unlock() }
    let n = (booting[udid] ?? 1) - 1
    booting[udid] = n > 0 ? n : nil
  }

  func isBooting(_ udid: String) -> Bool {
    lock.lock(); defer { lock.unlock() }
    return booting[udid] != nil
  }

  func targetAdded(_ targetInfo: any TargetInfo, in targetSet: any TargetSet) { report(targetInfo) }
  // idb never calls this (nor targetAdded: its notifier only calls targetUpdated); kept for the protocol and in case
  // a later idb does. A device Trek deletes is forgotten by the `delete` op (`DeviceHub.forget`, `InputHub.forget`).
  func targetRemoved(_ targetInfo: any TargetInfo, in targetSet: any TargetSet) {
    lock.lock(); last[targetInfo.udid] = nil; booted[targetInfo.udid] = nil; lock.unlock()
    let udid = targetInfo.udid
    if let streams { Task { await streams.stopAll(udid: udid) } }
    if let inputs { Task { await inputs.deviceLeftBooted(udid: udid) } }
  }
  func targetUpdated(_ targetInfo: any TargetInfo, in targetSet: any TargetSet) { report(targetInfo) }
}

func stateName(_ state: TargetState) -> String {
  switch state {
  case .shutdown: "shutdown"
  case .booting: "booting"
  case .booted: "booted"
  case .shuttingDown: "shuttingDown"
  default: "unknown"
  }
}

func describe(_ sim: Simulator) -> [String: Any] {
  [
    "udid": sim.udid, "name": sim.name, "state": stateName(sim.state),
    "runtime": sim.osVersion.name.rawValue, "deviceType": sim.deviceType.model.rawValue,
  ]
}
