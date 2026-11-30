// trek-sim: Trek's iOS Simulator helper. Framed JSON requests on stdin, framed replies/events/video on stdout,
// logs on stderr. The first frame is always a hello event.
import Foundation
import FBControlCore

@main struct TrekSim {
  static func main() async {
    signal(SIGPIPE, SIG_IGN)
    _ = FrameWriter.shared // moves stdout aside before anything can write to it
    let logger = ControlCoreGlobalConfiguration.systemLogger(
      writingToStderr: true, debugLogging: ProcessInfo.processInfo.environment["TREK_SIM_DEBUG"] == "1")
    ControlCoreGlobalConfiguration.defaultLogger = logger

    let info = checkHost()
    var hello: [String: Any] = ["ok": info.ok, "helperVersion": helperVersion]
    if let v = info.xcodeVersion { hello["xcodeVersion"] = v }
    if let v = info.xcodePath { hello["xcodePath"] = v }
    if let v = info.coreSimulatorVersion { hello["coreSimulatorVersion"] = v }
    var hub: DeviceHub?
    if info.ok {
      do { hub = try DeviceHub(logger: logger) } catch {
        hello["ok"] = false
        hello["problem"] = "CoreSimulator could not load: \(error)"
      }
    } else if let p = info.problem {
      hello["problem"] = p
    }
    sendEvent("hello", hello)

    // An unavailable host answers nothing but stays alive until stdin closes, so the server sees ok: false once
    // and doesn't restart-loop.
    guard let hub else {
      for await _ in stdinChunks() {}
      FrameWriter.shared.flush()
      return
    }
    let inputs = InputHub(logger: logger)
    let streams = StreamHub(inputs: inputs)
    await inputs.setGeometryListener { udid, geometry in await streams.geometryChanged(udid: udid, geometry: geometry) }
    hub.startStateEvents(streams: streams, inputs: inputs)
    var decoder = FrameDecoder()
    for await chunk in stdinChunks() {
      let incoming: [Incoming]
      do { incoming = try decoder.push(chunk) } catch {
        logError("\(error)")
        FrameWriter.shared.flush()
        exit(2)
      }
      for item in incoming {
        switch item {
        case let .request(request):
          Task { await handle(request, hub: hub, streams: streams, inputs: inputs) }
        case let .invalid(id, message):
          FrameWriter.shared.json(["id": id, "ok": false, "error": ["code": "FAILED", "message": message]])
        case let .unanswerable(message):
          logError("dropped \(message)")
        }
      }
    }
    await streams.stopEverything()
    FrameWriter.shared.flush()
  }
}

func stdinChunks() -> AsyncStream<Data> {
  AsyncStream { continuation in
    FileHandle.standardInput.readabilityHandler = { handle in
      let data = handle.availableData
      if data.isEmpty {
        handle.readabilityHandler = nil
        continuation.finish()
      } else {
        continuation.yield(data)
      }
    }
  }
}
