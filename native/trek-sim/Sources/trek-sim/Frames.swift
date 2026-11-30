// trek-sim's stdio frames, the same format as plugins/sim/shared/frames.ts:
// u32be length (of kind + payload) · u8 kind · payload.
// 'J' payload: UTF-8 JSON. 'V' payload: u32be streamId · u32be flags (bit 0 keyframe) · u64be timestampMicros · AU.
import Foundation

enum FrameKind: UInt8 { case json = 0x4A, video = 0x56 }
let maxFrameBytes = 16 * 1024 * 1024

/// A request from the server. JSONSerialization's objects are immutable Foundation values, so sharing them across
/// tasks is safe even though `[String: Any]` isn't `Sendable`.
struct Request: @unchecked Sendable {
  let id: Int
  let op: String
  let fields: [String: Any]
}

/// One decoded JSON frame from the server.
enum Incoming {
  case request(Request)
  /// An integer id but no string op: answered with FAILED.
  case invalid(id: Int, message: String)
  /// No integer id, so nothing can be answered: logged and dropped.
  case unanswerable(String)
}

struct FrameDecoder {
  private var buffer = Data()

  /// Returns whole frames; throws only on a framing error (length, kind, bad JSON, not an object), after which
  /// trek-sim exits 2.
  mutating func push(_ chunk: Data) throws -> [Incoming] {
    buffer.append(chunk)
    var out: [Incoming] = []
    while buffer.count >= 4 {
      let start = buffer.startIndex
      let length = Int(buffer[start..<(start + 4)].reduce(UInt32(0)) { ($0 << 8) | UInt32($1) })
      guard length >= 1, length <= maxFrameBytes else { throw TrekSimError.protocolError("frame length \(length)") }
      guard buffer.count >= 4 + length else { break }
      let kind = buffer[start + 4]
      let payload = buffer.subdata(in: (start + 5)..<(start + 4 + length))
      buffer = buffer.subdata(in: (start + 4 + length)..<buffer.endIndex)
      guard kind == FrameKind.json.rawValue else { throw TrekSimError.protocolError("frame kind \(kind) from the server") }
      let parsed: Any
      do { parsed = try JSONSerialization.jsonObject(with: payload) } catch { throw TrekSimError.protocolError("bad JSON") }
      guard let obj = parsed as? [String: Any] else { throw TrekSimError.protocolError("a JSON frame that is not an object") }
      if let id = integerField(obj["id"]) {
        if let op = obj["op"] as? String {
          out.append(.request(Request(id: id, op: op, fields: obj)))
        } else {
          out.append(.invalid(id: id, message: "op must be a string"))
        }
      } else {
        out.append(.unanswerable("a request without an integer id"))
      }
    }
    return out
  }
}

/// A JSON integer (an NSNumber that isn't a boolean and has no fraction), or nil.
func integerField(_ value: Any?) -> Int? {
  guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
  return value as? Int
}

func encodeFrame(kind: FrameKind, payload: Data) -> Data {
  var out = Data(capacity: 5 + payload.count)
  withUnsafeBytes(of: UInt32(1 + payload.count).bigEndian) { out.append(contentsOf: $0) }
  out.append(kind.rawValue)
  out.append(payload)
  return out
}

func encodeVideoPayload(streamId: UInt32, key: Bool, timestampMicros: UInt64, au: Data) -> Data {
  var out = Data(capacity: 16 + au.count)
  withUnsafeBytes(of: streamId.bigEndian) { out.append(contentsOf: $0) }
  withUnsafeBytes(of: UInt32(key ? 1 : 0).bigEndian) { out.append(contentsOf: $0) }
  withUnsafeBytes(of: timestampMicros.bigEndian) { out.append(contentsOf: $0) }
  out.append(au)
  return out
}

enum TrekSimError: Error, CustomStringConvertible {
  case protocolError(String), notFound(String), badState(String), failed(String)
  var code: String {
    switch self {
    case .protocolError, .failed: "FAILED"
    case .notFound: "NOT_FOUND"
    case .badState: "BAD_STATE"
    }
  }
  var description: String {
    switch self { case let .protocolError(m), let .notFound(m), let .badState(m), let .failed(m): m }
  }
}
