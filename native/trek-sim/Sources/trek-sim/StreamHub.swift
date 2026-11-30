import Foundation
import FBSimulatorControl

/// H.264 streams per device. A stub until Task 13.
actor StreamHub {
  func start(sim: Simulator, streamId: UInt32, scale: Double, fps: Int) throws -> (width: Int, height: Int) {
    throw TrekSimError.failed("streams are not built yet")
  }
  func stop(streamId: UInt32) {}
  func stopAll(udid: String) {}
  func stopEverything() {}
  func requestKeyFrame(streamId: UInt32) throws { throw TrekSimError.notFound("no stream \(streamId)") }
}
