import Foundation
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
      case .shutdown: try await sim.lifecycle.boot(SimulatorBootConfiguration.default)
      default: throw TrekSimError.badState("\(sim.udid) is \(stateName(sim.state))")
      }
      result = [:]
    case "shutdown":
      let sim = try hub.simulator(try string(request, "udid"))
      await streams.stopAll(udid: sim.udid)
      if sim.state != .shutdown { try await sim.power.shutdown() }
      result = [:]
    case "streamStart":
      let sim = try hub.simulator(try string(request, "udid"))
      guard sim.state == .booted else { throw TrekSimError.badState("\(sim.udid) is not booted") }
      let streamId = UInt32(try int(request, "streamId"))
      let size = try await streams.start(
        sim: sim, streamId: streamId, scale: double(request, "scale", 0.5), fps: Int(double(request, "fps", 30)))
      result = ["width": size.width, "height": size.height]
    case "streamStop":
      await streams.stop(streamId: UInt32(try int(request, "streamId")))
      result = [:]
    case "keyFrame":
      try await streams.requestKeyFrame(streamId: UInt32(try int(request, "streamId")))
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

func int(_ r: Request, _ k: String) throws -> Int {
  guard let v = r.fields[k] as? Int else { throw TrekSimError.failed("\(k) is required") }
  return v
}

func double(_ r: Request, _ k: String, _ d: Double) -> Double {
  (r.fields[k] as? Double) ?? (r.fields[k] as? Int).map(Double.init) ?? d
}
