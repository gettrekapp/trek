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

  func simulator(_ udid: String) throws -> Simulator {
    guard let sim = control.set.simulator(withUDID: udid) else { throw TrekSimError.notFound("no simulator \(udid)") }
    return sim
  }

  func list() -> [[String: Any]] {
    control.set.allSimulators.map(describe)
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

  func targetAdded(_ targetInfo: any TargetInfo, in targetSet: any TargetSet) { report(targetInfo) }
  func targetRemoved(_ targetInfo: any TargetInfo, in targetSet: any TargetSet) {
    lock.lock(); last[targetInfo.udid] = nil; lock.unlock()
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
