// Run locally on the rasterized album covers. No audio, network or file system writes.
import Foundation
import Vision

struct Observation: Codable {
    let text: String
    let confidence: Float
    let height: CGFloat
}

while let file = readLine() {
    autoreleasepool {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US", "ja-JP", "ko-KR"]
        request.usesLanguageCorrection = false
        request.minimumTextHeight = 0.018
        do {
            try VNImageRequestHandler(url: URL(fileURLWithPath: file)).perform([request])
            let results = (request.results ?? []).sorted { $0.boundingBox.height > $1.boundingBox.height }
            let words = results.prefix(16).compactMap { item -> Observation? in
                guard let first = item.topCandidates(1).first, first.confidence > 0.3 else { return nil }
                return Observation(text: String(first.string.prefix(90)), confidence: first.confidence, height: item.boundingBox.height)
            }
            let json = try JSONEncoder().encode(words)
            print(String(decoding: json, as: UTF8.self))
        } catch {
            print("[]")
        }
        fflush(stdout)
    }
}
