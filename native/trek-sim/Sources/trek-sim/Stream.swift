import Foundation
import FBControlCore
import FBSimulatorControl
import FBSimulatorVideo
import FBVideoCore

/// Writes each Annex-B access unit as one 'V' frame with the stream id, keyframe flag and host time.
/// With the `.annexB` transport idb calls `consumeData(_:)` exactly once per access unit, and keyframes carry SPS+PPS.
final class StreamConsumer: DataConsumer, @unchecked Sendable {
  let streamId: UInt32
  private let start = DispatchTime.now().uptimeNanoseconds
  init(streamId: UInt32) { self.streamId = streamId }

  /// idb's encoder checks this before encoding each frame and skips the frame (owing a keyframe if one was due)
  /// when more than 2 are unwritten, so a slow stdout drops frames instead of growing a queue or blocking.
  var consumption: DataConsumption { .queued(unprocessed: FrameWriter.shared.queuedVideoCount) }

  func consumeData(_ data: Data) {
    let micros = (DispatchTime.now().uptimeNanoseconds - start) / 1000
    FrameWriter.shared.video(encodeVideoPayload(streamId: streamId, key: containsIDR(data), timestampMicros: micros, au: data))
  }

  func consumeEndOfFile() {}
}

/// Whether an Annex-B access unit holds an IDR slice (NAL type 5); same rule as frames.ts's isKeyFrameAU.
func containsIDR(_ au: Data) -> Bool {
  au.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Bool in
    let b = raw.bindMemory(to: UInt8.self)
    var i = 0
    while i + 3 < b.count {
      if b[i] == 0, b[i + 1] == 0, b[i + 2] == 1 {
        if b[i + 3] & 0x1f == 5 { return true }
        i += 3
      } else {
        i += 1
      }
    }
    return false
  }
}

/// H.264 streams by stream id. A stream that stops on its own (the framebuffer went away) sends `streamEnded`;
/// one stopped by `streamStop` doesn't; one stopped by `shutdown` (`stopAll(udid:)`) does.
actor StreamHub {
  private struct Running {
    let udid: String
    let operation: any VideoStreamOperation
  }
  private var running: [UInt32: Running] = [:]

  func start(sim: Simulator, streamId: UInt32, scale: Double, fps: Int) async throws -> (width: Int, height: Int) {
    if running[streamId] != nil { throw TrekSimError.badState("stream \(streamId) is already running") }
    guard let screen = sim.screenInfo else { throw TrekSimError.failed("\(sim.udid) has no screen info") }
    let config = VideoStreamConfiguration(
      format: .compressedVideo(withCodec: .h264, transport: .annexB),
      framesPerSecond: fps, rateControl: .quality(0.2), scaleFactor: scale, keyFrameRate: 2)
    let op = try await sim.videoStream.create(configuration: config, to: StreamConsumer(streamId: streamId))
    if running[streamId] != nil {
      // Another start for the same id won the race while this one awaited.
      try? await op.stopStreaming()
      throw TrekSimError.badState("stream \(streamId) is already running")
    }
    running[streamId] = Running(udid: sim.udid, operation: op)
    watchEnd(streamId: streamId, operation: op)
    return outputSize(widthPixels: Int(screen.widthPixels), heightPixels: Int(screen.heightPixels), scale: scale)
  }

  func stop(streamId: UInt32) async {
    guard let r = running.removeValue(forKey: streamId) else { return }
    do { try await r.operation.stopStreaming() } catch { logError("stream \(streamId) stop: \(error)") }
  }

  func stopAll(udid: String) async {
    for (id, r) in running where r.udid == udid {
      await stop(streamId: id)
      sendEvent("streamEnded", ["streamId": Int(id)])
    }
  }

  func stopEverything() async {
    for id in Array(running.keys) { await stop(streamId: id) }
  }

  func requestKeyFrame(streamId: UInt32) throws {
    guard let r = running[streamId] else { throw TrekSimError.notFound("no stream \(streamId)") }
    guard let stream = r.operation as? SimulatorVideoStream else { throw TrekSimError.failed("stream \(streamId) can't make keyframes") }
    stream.requestKeyFrame()
  }

  private func ended(streamId: UInt32, error: (any Error)?) {
    guard running.removeValue(forKey: streamId) != nil else { return } // stopped by us
    var fields: [String: Any] = ["streamId": Int(streamId)]
    if let error { fields["error"] = String(describing: error) }
    sendEvent("streamEnded", fields)
  }

  private nonisolated func watchEnd(streamId: UInt32, operation: any VideoStreamOperation) {
    Task {
      do {
        try await operation.awaitCompletion()
        await self.ended(streamId: streamId, error: nil)
      } catch {
        await self.ended(streamId: streamId, error: error)
      }
    }
  }
}

/// The encoder's output size, computed as idb's VideoOutputDimensions does (it's internal to FBSimulatorVideo):
/// a factor strictly between 0 and 1 scales with floor, then each side is rounded up to even.
func outputSize(widthPixels: Int, heightPixels: Int, scale: Double) -> (width: Int, height: Int) {
  var w = widthPixels, h = heightPixels
  if scale > 0, scale < 1 {
    w = Int(floor(scale * Double(widthPixels)))
    h = Int(floor(scale * Double(heightPixels)))
  }
  return (w + w % 2, h + h % 2)
}
