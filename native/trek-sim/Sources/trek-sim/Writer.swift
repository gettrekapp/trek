import Foundation

/// All frame writes go through here, so frames never interleave. JSON never waits behind video: video writes are
/// dropped (the caller's backpressure) when more than `maxQueuedVideo` are pending.
final class FrameWriter: @unchecked Sendable {
  static let shared = FrameWriter()
  private let queue = DispatchQueue(label: "trek-sim.stdout")
  private let lock = NSLock()
  private var queuedVideo = 0
  private var fd: Int32 = STDOUT_FILENO
  let maxQueuedVideo = 8

  /// Keeps the real stdout for frames only and points fd 1 at stderr, so a stray print or NSLog-to-stdout from
  /// idb or CoreSimulator can never corrupt the frame stream. Call once, first thing.
  func takeStdout() {
    let saved = dup(STDOUT_FILENO)
    guard saved >= 0 else { return }
    fd = saved
    dup2(STDERR_FILENO, STDOUT_FILENO)
  }

  func json(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object) else {
      logError("could not encode \(object)")
      return
    }
    let frame = encodeFrame(kind: .json, payload: data)
    let fd = self.fd
    queue.async { writeAll(fd, frame) }
  }

  /// Returns false when the frame was dropped.
  @discardableResult func video(_ payload: Data) -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard queuedVideo < maxQueuedVideo else { return false }
    queuedVideo += 1
    let frame = encodeFrame(kind: .video, payload: payload)
    let fd = self.fd
    queue.async { [self] in
      writeAll(fd, frame)
      lock.lock(); queuedVideo -= 1; lock.unlock()
    }
    return true
  }

  /// Video frames queued but not yet written (what the encoder's back-pressure check reads).
  var queuedVideoCount: Int {
    lock.lock(); defer { lock.unlock() }
    return queuedVideo
  }

  /// Waits for every queued frame to be written.
  func flush() { queue.sync {} }
}

private func writeAll(_ fd: Int32, _ data: Data) {
  data.withUnsafeBytes { raw in
    guard let base = raw.baseAddress else { return }
    var offset = 0
    while offset < raw.count {
      let n = write(fd, base.advanced(by: offset), raw.count - offset)
      if n < 0 {
        if errno == EINTR { continue }
        exit(0) // the server closed our stdout: we're done
      }
      offset += n
    }
  }
}

func sendEvent(_ name: String, _ fields: [String: Any] = [:]) {
  var obj = fields
  obj["event"] = name
  FrameWriter.shared.json(obj)
}

func logError(_ message: String) {
  FileHandle.standardError.write(Data("trek-sim: \(message)\n".utf8))
}
