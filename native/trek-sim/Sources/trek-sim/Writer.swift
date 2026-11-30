import Foundation

/// All frame writes go through here, so frames never interleave. JSON never waits behind video: video writes are
/// dropped (the caller's backpressure) when more than `maxQueuedVideo` are pending.
final class FrameWriter: @unchecked Sendable {
  static let shared = FrameWriter()
  private let queue = DispatchQueue(label: "trek-sim.stdout")
  private let lock = NSLock()
  private var queuedVideo = 0
  private let fd: Int32
  let maxQueuedVideo = 8

  /// Keeps the real stdout (close-on-exec, so children never inherit it) for frames only and points fd 1 at
  /// stderr, so a stray print or NSLog-to-stdout from idb or CoreSimulator can never corrupt the frame stream.
  /// `main` touches `shared` first thing so this runs before anything else can write.
  private init() {
    let saved = fcntl(STDOUT_FILENO, F_DUPFD_CLOEXEC, 3)
    if saved >= 0 {
      fd = saved
      dup2(STDERR_FILENO, STDOUT_FILENO)
    } else {
      fd = STDOUT_FILENO
      logError("could not keep stdout apart (errno \(errno)); frames go to fd 1")
    }
  }

  func json(_ object: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(object), let data = try? JSONSerialization.data(withJSONObject: object) else {
      logError("could not encode \(object)")
      if let id = object["id"] as? Int {
        json(["id": id, "ok": false, "error": ["code": "FAILED", "message": "could not encode the reply"]])
      }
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
        let e = errno
        if e == EINTR { continue }
        // The server closed our stdout (EPIPE): we're done. Anything else is logged first.
        if e != EPIPE { logError("frame write failed (errno \(e))") }
        _exit(0)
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
