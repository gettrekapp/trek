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
  private let lock = NSLock()
  private weak var stream: SimulatorVideoStream?

  init(streamId: UInt32) { self.streamId = streamId }

  /// Set once idb has created the stream, so a dropped frame can ask it for a keyframe.
  func attach(_ stream: SimulatorVideoStream) {
    lock.lock(); self.stream = stream; lock.unlock()
  }

  /// idb's encoder checks this before encoding each frame and skips the frame (owing a keyframe if one was due)
  /// when more than 2 are unwritten, so a slow stdout drops frames instead of growing a queue or blocking. The
  /// count is shared by every stream, because they all share one stdout.
  var consumption: DataConsumption { .queued(unprocessed: FrameWriter.shared.queuedVideoCount) }

  func consumeData(_ data: Data) {
    let micros = (DispatchTime.now().uptimeNanoseconds - start) / 1000
    let sent = FrameWriter.shared.video(
      encodeVideoPayload(streamId: streamId, key: containsIDR(data), timestampMicros: micros, au: data))
    if !sent {
      // An encoded frame was dropped after the fact (the writer's cap), so later P-frames reference a frame the
      // client never got: ask for a keyframe to resync.
      lock.lock(); let stream = self.stream; lock.unlock()
      stream?.requestKeyFrame()
    }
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

/// The server's streamStart timeout is 15 s; give up a little earlier so the reply says why.
let streamStartTimeout: Duration = .seconds(12)

private enum StartOutcome: Sendable {
  case started(any VideoStreamOperation)
  case failed(any Error)
  case timedOut
}

/// H.264 streams by stream id. `streamStop` ends a stream quietly; `stopAll(udid:)` (shutdown, or the device
/// leaving `booted` by any route) sends `streamEnded` for each. A rotation that changes a stream's encoded size
/// sends `streamResized`.
actor StreamHub {
  private struct Running {
    let udid: String
    let operation: any VideoStreamOperation
    let scale: Double
    /// The encoded size last reported (streamStart's reply, then streamResized).
    var size: (width: Int, height: Int)
    /// Holds one of `inputs`' prepares for its device, released when the stream ends.
    var prepared = false
  }
  private var running: [UInt32: Running] = [:]
  private let inputs: InputHub

  init(inputs: InputHub) { self.inputs = inputs }

  func start(sim: Simulator, streamId: UInt32, scale: Double, fps: Int) async throws -> (width: Int, height: Int) {
    if running[streamId] != nil { throw TrekSimError.badState("stream \(streamId) is already running") }
    guard let screen = sim.screenInfo else { throw TrekSimError.failed("\(sim.udid) has no screen info") }
    let config = VideoStreamConfiguration(
      format: .compressedVideo(withCodec: .h264, transport: .annexB),
      framesPerSecond: fps, rateControl: .quality(0.2), scaleFactor: scale, keyFrameRate: 2)
    let consumer = StreamConsumer(streamId: streamId)
    let op = try await createWithDeadline(sim: sim, config: config, consumer: consumer)
    if running[streamId] != nil {
      // Another start for the same id won the race while this one awaited.
      try? await op.stopStreaming()
      throw TrekSimError.badState("stream \(streamId) is already running")
    }
    if let stream = op as? SimulatorVideoStream { consumer.attach(stream) }
    var size = outputSize(widthPixels: Int(screen.widthPixels), heightPixels: Int(screen.heightPixels), scale: scale)
    running[streamId] = Running(udid: sim.udid, operation: op, scale: scale, size: size)
    // Register first, then check, with no await between: CoreSimulator updates the state before it notifies, so
    // either this check sees the device leaving `booted`, or the state event's stopAll reaches the actor after
    // the stream is registered and stops it.
    guard sim.state == .booted else {
      await stop(streamId: streamId)
      throw TrekSimError.badState("\(sim.udid) left booted while its stream started")
    }
    watchEnd(streamId: streamId, operation: op)
    // Warm input and follow the display. A geometry already known (another stream of this device) gives the
    // rotated size now; otherwise a rotated device's first geometry soon follows as streamResized.
    let registered = size
    let known = await inputs.prepare(sim: sim)
    guard running[streamId] != nil else {
      // Stopped while preparing.
      await inputs.release(udid: sim.udid)
      return size
    }
    running[streamId]?.prepared = true
    // Unless a geometryChanged during the await already set a newer size.
    if let known, let current = running[streamId]?.size, current == registered {
      size = encodedSize(known, scale: scale)
      running[streamId]?.size = size
    }
    // A rotation while preparing may already have moved the size on (and sent streamResized).
    return running[streamId]?.size ?? size
  }

  /// A device's display geometry changed: report each of its streams whose encoded size changed with it.
  func geometryChanged(udid: String, geometry: SimulatorDisplayGeometry) {
    for (id, r) in running where r.udid == udid {
      let size = encodedSize(geometry, scale: r.scale)
      guard size != r.size else { continue }
      running[id]?.size = size
      sendEvent("streamResized", ["streamId": Int(id), "width": size.width, "height": size.height])
    }
  }

  /// `videoStream.create` waits for the first surface with no deadline. Race it against `streamStartTimeout`;
  /// on timeout the create is cancelled (idb fails the pending start with CancellationError). A create that still
  /// finishes after losing the race is stopped, so no stream leaks.
  private nonisolated func createWithDeadline(
    sim: Simulator, config: VideoStreamConfiguration, consumer: StreamConsumer
  ) async throws -> any VideoStreamOperation {
    let outcome = await withTaskGroup(of: StartOutcome.self) { group -> StartOutcome in
      group.addTask {
        do { return .started(try await sim.videoStream.create(configuration: config, to: consumer)) }
        catch { return .failed(error) }
      }
      group.addTask {
        try? await Task.sleep(for: streamStartTimeout)
        return .timedOut
      }
      let first = await group.next() ?? .timedOut
      group.cancelAll()
      for await late in group {
        if case let .started(op) = late, case .timedOut = first { try? await op.stopStreaming() }
      }
      return first
    }
    switch outcome {
    case let .started(op): return op
    case let .failed(error): throw error
    case .timedOut: throw TrekSimError.failed("no screen after \(streamStartTimeout.components.seconds) s")
    }
  }

  func stop(streamId: UInt32) async {
    guard let r = running.removeValue(forKey: streamId) else { return }
    if r.prepared { await inputs.release(udid: r.udid) }
    do { try await r.operation.stopStreaming() } catch { logError("stream \(streamId) stop: \(error)") }
  }

  func stopAll(udid: String) async {
    for (id, r) in running where r.udid == udid {
      guard running[id] != nil else { continue } // a concurrent stopAll got it first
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

  private func ended(streamId: UInt32, error: (any Error)?) async {
    guard let r = running.removeValue(forKey: streamId) else { return } // stopped by us
    if r.prepared { await inputs.release(udid: r.udid) }
    var fields: [String: Any] = ["streamId": Int(streamId)]
    if let error { fields["error"] = String(describing: error) }
    sendEvent("streamEnded", fields)
  }

  /// A backstop: today idb's `awaitCompletion` returns only after `stopStreaming` (and never throws), so streams
  /// end through `stop`/`stopAll`, which remove the id first and make `ended` a no-op. Kept for a future idb whose
  /// stream can end on its own, and the error branch for one whose completion can fail.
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
