import Foundation
import FBControlCore
import FBSimulatorControl

func handle(_ request: Request, hub: DeviceHub, streams: StreamHub) async {
  do {
    let result: [String: Any]
    switch request.op {
    case "list":
      result = ["devices": hub.list()]
    case "boot":
      let sim = try hub.simulator(try string(request, "udid"))
      switch sim.state {
      case .booted: break
      case .shutdown: try await boot(sim)
      default: throw TrekSimError.badState("\(sim.udid) is \(stateName(sim.state))")
      }
      result = [:]
    case "shutdown":
      let sim = try hub.simulator(try string(request, "udid"))
      await streams.stopAll(udid: sim.udid)
      if sim.state != .shutdown { try await sim.power.shutdown() }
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

/// A number field, or `d` when absent; anything else present is an error.
func double(_ r: Request, _ k: String, _ d: Double) throws -> Double {
  guard let raw = r.fields[k] else { return d }
  guard let n = raw as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else {
    throw TrekSimError.failed("\(k) must be a number")
  }
  return n.doubleValue
}

/// The server's boot timeout is 120 s; give up a little earlier so the reply says why.
let bootUsableTimeout: TimeInterval = 110

/// Boots without `.verifyUsable` (that wait has no deadline), then waits for usable with one.
func boot(_ sim: Simulator) async throws {
  try await sim.lifecycle.boot(SimulatorBootConfiguration(options: [], environment: [:]))
  do {
    try await sim.lifecycle.resolveUsable(deadline: PollDeadline(timeout: bootUsableTimeout, waitingFor: "\(sim.udid) to be usable"))
  } catch is PollTimeoutError {
    throw TrekSimError.failed("\(sim.udid) not usable after \(Int(bootUsableTimeout)) s")
  }
}
