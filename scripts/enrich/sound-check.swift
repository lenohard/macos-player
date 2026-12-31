import AVFoundation
import Foundation
import SoundAnalysis

let groups = [
  "sing": ["singing", "choir_singing", "rapping", "humming"],
  "speech": ["speech", "conversation", "narration_monologue", "whispering"],
  "music": ["music"],
  "nature": ["bird", "bird_vocalization", "bird_chirp_tweet", "bird_squawk", "insect", "cricket", "rain", "wind", "ocean", "waves_surf", "stream"],
  "instrument": ["flute", "saxophone", "violin_fiddle", "string_section", "guitar", "piano", "organ", "oboe", "harmonica", "harp", "trumpet", "clarinet", "cello", "orchestra", "brass_instrument"]
]
final class Detector: NSObject, SNResultsObserving {
  let done = DispatchSemaphore(value: 0)
  var events: [[String: Double]] = []
  func request(_ request: SNRequest, didProduce result: SNResult) {
    guard let result = result as? SNClassificationResult else { return }
    var row: [String: Double] = [:]
    for (name, labels) in groups {
      row[name] = labels.map { result.classification(forIdentifier: $0)?.confidence ?? 0 }.max()
    }
    events.append(row)
  }
  func request(_ request: SNRequest, didFailWithError error: Error) { done.signal() }
  func requestDidComplete(_ request: SNRequest) { done.signal() }
}

let input = FileHandle.standardInput
func read(_ n: Int) -> Data? {
  var data = Data()
  while data.count < n {
    let chunk = input.readData(ofLength: n - data.count)
    guard !chunk.isEmpty else { return nil }
    data.append(chunk)
  }
  return data
}
func analyze(_ bytes: Data) throws -> Data {
  let format = AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1)!
  let frames = AVAudioFrameCount(bytes.count/4)
  let audio = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames)!
  audio.frameLength = frames
  _ = bytes.withUnsafeBytes { memcpy(audio.floatChannelData![0], $0.baseAddress!, bytes.count) }
  let analyzer = SNAudioStreamAnalyzer(format: format)
  let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
  request.overlapFactor = 0
  let detector = Detector()
  try analyzer.add(request, withObserver: detector)
  analyzer.analyze(audio, atAudioFramePosition: 0)
  analyzer.completeAnalysis()
  guard detector.done.wait(timeout: .now() + 15) == .success else { return Data("[]".utf8) }
  return try JSONEncoder().encode(detector.events)
}
// Foundation may autorelease the full PCM buffer during readData. Bound its lifetime
// to one recording, including the header and the payload read, in long batches.
func processOne() -> Bool {
  guard let header = read(4) else { return false }
  let n = header.withUnsafeBytes { Int($0.loadUnaligned(as: UInt32.self)) }
  guard n >= 16000 * 4 && n <= 16000 * 4 * 90, n % 4 == 0, let bytes = read(n) else { return false }
  let out = (try? analyze(bytes)) ?? Data("[]".utf8)
  FileHandle.standardOutput.write(out + Data([0x0a]))
  return true
}
while autoreleasepool(invoking: processOne) {}
