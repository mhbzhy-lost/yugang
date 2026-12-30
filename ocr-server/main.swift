import CoreGraphics
import Darwin
import Foundation
import ImageIO
import Vision

// MARK: - Constants

private let maxConnections = 16
private let maxHeaderBytes = 16 * 1024
private let maxHeaderLines = 64
private let maxBodyBytes = 16 * 1024 * 1024
private let headerTimeoutSec = 2
private let bodyTimeoutSec = 5
private let writeTimeoutSec = 2
private let visionConcurrency = 2
private let maxVisionWaiting = 8
private let visionWaitTimeoutSec: Double = 3.0
private let maxImageDimension = 32768
private let maxImagePixels: Int64 = 100_000_000

// MARK: - Concurrency & State

private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Int = 0
    private let limit: Int

    init(limit: Int) {
        self.limit = limit
    }

    func tryAcquire() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if value >= limit {
            return false
        }
        value += 1
        return true
    }

    func release() {
        lock.lock()
        defer { lock.unlock() }
        if value > 0 {
            value -= 1
        }
    }
}

private let activeConnections = Counter(limit: maxConnections)
private let visionWaiting = Counter(limit: maxVisionWaiting)
private let visionSemaphore = DispatchSemaphore(value: visionConcurrency)

private func envString(_ key: String) -> String {
    guard let ptr = getenv(key) else { return "" }
    return String(cString: ptr).trimmingCharacters(in: .whitespacesAndNewlines)
}

private let ocrPort: UInt16 = {
    let raw = envString("OCR_PORT")
    if let parsed = UInt16(raw), parsed > 0 {
        return parsed
    }
    return 19345
}()

private let ocrToken: String = envString("OCR_TOKEN")

// MARK: - Helpers

private func constantTimeEquals(_ a: String, _ b: String) -> Bool {
    let ab = Array(a.utf8)
    let bb = Array(b.utf8)
    guard ab.count == bb.count, !ab.isEmpty else { return false }
    var diff: UInt8 = 0
    for i in 0..<ab.count {
        diff |= ab[i] ^ bb[i]
    }
    return diff == 0
}

private func isAuthorized(_ headers: [String: String]) -> Bool {
    guard !ocrToken.isEmpty else { return false }
    guard let auth = headers["authorization"] else { return false }
    let prefix = "Bearer "
    guard auth.hasPrefix(prefix) else { return false }
    let provided = String(auth.dropFirst(prefix.count))
    return constantTimeEquals(provided, ocrToken)
}

private func setSocketTimeout(_ fd: Int32, option: Int32, seconds: Int) {
    var tv = timeval(tv_sec: seconds, tv_usec: 0)
    withUnsafePointer(to: &tv) { ptr in
        _ = setsockopt(fd, SOL_SOCKET, option, ptr, socklen_t(MemoryLayout<timeval>.size))
    }
}

private func writeAll(_ fd: Int32, data: Data) -> Bool {
    return data.withUnsafeBytes { rawBuf in
        guard let base = rawBuf.baseAddress else { return true }
        var sent = 0
        let total = rawBuf.count
        while sent < total {
            let n = Darwin.write(fd, base.advanced(by: sent), total - sent)
            if n < 0 {
                if errno == EINTR { continue }
                return false
            }
            if n == 0 { return false }
            sent += n
        }
        return true
    }
}

private func sendResponse(_ fd: Int32, status: Int, reason: String, body: Data, contentType: String = "application/json; charset=utf-8") {
    let header = "HTTP/1.1 \(status) \(reason)\r\nContent-Type: \(contentType)\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
    var packet = Data(header.utf8)
    packet.append(body)
    setSocketTimeout(fd, option: SO_SNDTIMEO, seconds: writeTimeoutSec)
    _ = writeAll(fd, data: packet)
}

private func sendJSONError(_ fd: Int32, status: Int, reason: String, code: String) {
    let body = Data("{\"ok\":false,\"error\":\"\(code)\"}".utf8)
    sendResponse(fd, status: status, reason: reason, body: body)
}

private func isTimeoutErrno(_ err: Int32) -> Bool {
    return err == EAGAIN || err == EWOULDBLOCK || err == ETIMEDOUT
}

private func monotonicNow() -> Double {
    var ts = timespec()
    clock_gettime(CLOCK_MONOTONIC, &ts)
    return Double(ts.tv_sec) + Double(ts.tv_nsec) / 1_000_000_000.0
}

private func setSocketTimeoutRemaining(_ fd: Int32, option: Int32, remainingSec: Double) -> Bool {
    if remainingSec <= 0.001 { return false }
    let clamped = min(remainingSec, 60.0)
    let secs = Int(clamped)
    let usecs = max(1000, Int((clamped - Double(secs)) * 1_000_000.0))
    var tv = timeval(tv_sec: secs, tv_usec: __darwin_suseconds_t(usecs))
    withUnsafePointer(to: &tv) { ptr in
        _ = setsockopt(fd, SOL_SOCKET, option, ptr, socklen_t(MemoryLayout<timeval>.size))
    }
    return true
}

private enum ReadRequestError: Error {
    case timeout
    case unauthorized
    case badRequest
    case headerTooLarge
    case lengthRequired
    case payloadTooLarge
    case closed
}

private struct ParsedRequest {
    let method: String
    let path: String
    let headers: [String: String]
    let body: Data
}

private func readHTTPRequest(_ fd: Int32) -> Result<ParsedRequest, ReadRequestError> {
    let headerDeadline = monotonicNow() + Double(headerTimeoutSec)

    var buffer = Data()
    var headerEndIndex: Int?
    let delimiter = Data([0x0D, 0x0A, 0x0D, 0x0A]) // \r\n\r\n
    var chunk = [UInt8](repeating: 0, count: 4096)

    while headerEndIndex == nil {
        let remaining = headerDeadline - monotonicNow()
        guard setSocketTimeoutRemaining(fd, option: SO_RCVTIMEO, remainingSec: remaining) else {
            return .failure(.timeout)
        }
        let n = Darwin.read(fd, &chunk, chunk.count)
        if n < 0 {
            if errno == EINTR { continue }
            if isTimeoutErrno(errno) { return .failure(.timeout) }
            return .failure(.closed)
        }
        if n == 0 {
            return buffer.isEmpty ? .failure(.closed) : .failure(.badRequest)
        }
        buffer.append(contentsOf: chunk[0..<n])
        if let range = buffer.range(of: delimiter) {
            if range.lowerBound > maxHeaderBytes {
                return .failure(.headerTooLarge)
            }
            headerEndIndex = range.upperBound
        } else if buffer.count > maxHeaderBytes {
            return .failure(.headerTooLarge)
        }
    }

    guard let bodyStart = headerEndIndex else { return .failure(.badRequest) }
    let headerData = buffer.subdata(in: 0..<(bodyStart - 4))
    guard let headerStr = String(data: headerData, encoding: .utf8) else {
        return .failure(.badRequest)
    }

    let rawLines = headerStr.components(separatedBy: "\r\n")
    guard !rawLines.isEmpty, rawLines.count <= maxHeaderLines else {
        return .failure(.headerTooLarge)
    }

    let requestLineParts = rawLines[0].split(separator: " ", omittingEmptySubsequences: true)
    guard requestLineParts.count >= 2 else { return .failure(.badRequest) }
    let method = String(requestLineParts[0]).uppercased()
    let rawTarget = String(requestLineParts[1])
    let path = rawTarget.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? rawTarget

    var headers: [String: String] = [:]
    for line in rawLines.dropFirst() {
        guard let colon = line.firstIndex(of: ":") else { return .failure(.badRequest) }
        let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
        let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        headers[name] = value
    }

    if let te = headers["transfer-encoding"], !te.isEmpty {
        return .failure(.lengthRequired)
    }

    // 读大请求体之前先做鉴权：未授权 POST /ocr 立即 401，防止慢速未授权大包占满连接池。
    if path == "/ocr" && method == "POST" && !isAuthorized(headers) {
        return .failure(.unauthorized)
    }

    var contentLength = 0
    if method == "POST" {
        guard let clStr = headers["content-length"], let cl = Int(clStr), cl >= 0 else {
            return .failure(.lengthRequired)
        }
        if cl > maxBodyBytes {
            return .failure(.payloadTooLarge)
        }
        contentLength = cl
    } else if let clStr = headers["content-length"], let cl = Int(clStr) {
        if cl < 0 { return .failure(.badRequest) }
        if cl > maxBodyBytes { return .failure(.payloadTooLarge) }
        contentLength = cl
    }

    var body = buffer.subdata(in: bodyStart..<buffer.count)
    if body.count > contentLength {
        body = body.subdata(in: 0..<contentLength)
    }

    if body.count < contentLength {
        let bodyDeadline = monotonicNow() + Double(bodyTimeoutSec)
        let remainingInitial = contentLength - body.count
        var bodyChunk = [UInt8](repeating: 0, count: min(65536, max(4096, remainingInitial)))
        while body.count < contentLength {
            let remaining = bodyDeadline - monotonicNow()
            guard setSocketTimeoutRemaining(fd, option: SO_RCVTIMEO, remainingSec: remaining) else {
                return .failure(.timeout)
            }
            let toRead = min(bodyChunk.count, contentLength - body.count)
            let n = Darwin.read(fd, &bodyChunk, toRead)
            if n < 0 {
                if errno == EINTR { continue }
                if isTimeoutErrno(errno) { return .failure(.timeout) }
                return .failure(.closed)
            }
            if n == 0 {
                return .failure(.badRequest)
            }
            body.append(contentsOf: bodyChunk[0..<n])
        }
    }

    return .success(ParsedRequest(method: method, path: path, headers: headers, body: body))
}

// MARK: - Image Decoding & Orientation

private func cgImageOrientation(from props: [CFString: Any]?) -> CGImagePropertyOrientation {
    guard let props = props,
          let raw = props[kCGImagePropertyOrientation] as? UInt32,
          let orientation = CGImagePropertyOrientation(rawValue: raw) else {
        return .up
    }
    return orientation
}

private func renderUprightCGImage(from data: Data) -> CGImage? {
    let options: [CFString: Any] = [kCGImageSourceShouldCache: false]
    guard let source = CGImageSourceCreateWithData(data as CFData, options as CFDictionary) else {
        return nil
    }
    let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
    guard let rawImage = CGImageSourceCreateImageAtIndex(source, 0, options as CFDictionary) else {
        return nil
    }

    let rawW = rawImage.width
    let rawH = rawImage.height
    if rawW <= 0 || rawH <= 0 || rawW > maxImageDimension || rawH > maxImageDimension {
        return nil
    }
    if Int64(rawW) * Int64(rawH) > maxImagePixels {
        return nil
    }

    let orientation = cgImageOrientation(from: props)
    if orientation == .up {
        return rawImage
    }

    let swapsAxes: Bool
    switch orientation {
    case .left, .leftMirrored, .right, .rightMirrored:
        swapsAxes = true
    default:
        swapsAxes = false
    }

    let targetW = swapsAxes ? rawH : rawW
    let targetH = swapsAxes ? rawW : rawH
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: targetW,
        height: targetH,
        bitsPerComponent: 8,
        bytesPerRow: targetW * 4,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return nil
    }

    var transform = CGAffineTransform.identity
    switch orientation {
    case .down, .downMirrored:
        transform = transform.translatedBy(x: CGFloat(targetW), y: CGFloat(targetH)).rotated(by: .pi)
    case .left, .leftMirrored:
        transform = transform.translatedBy(x: CGFloat(targetW), y: 0).rotated(by: .pi / 2)
    case .right, .rightMirrored:
        transform = transform.translatedBy(x: 0, y: CGFloat(targetH)).rotated(by: -.pi / 2)
    default:
        break
    }

    switch orientation {
    case .upMirrored, .downMirrored:
        transform = transform.translatedBy(x: CGFloat(targetW), y: 0).scaledBy(x: -1, y: 1)
    case .leftMirrored, .rightMirrored:
        transform = transform.translatedBy(x: CGFloat(targetH), y: 0).scaledBy(x: -1, y: 1)
    default:
        break
    }

    ctx.concatenate(transform)
    ctx.draw(rawImage, in: CGRect(x: 0, y: 0, width: rawW, height: rawH))
    return ctx.makeImage()
}

private func downscaleCGImage(_ image: CGImage, maxSide: Int) -> CGImage? {
    let w = image.width
    let h = image.height
    let maxDim = max(w, h)
    if maxDim <= maxSide {
        return image
    }
    let scale = Double(maxSide) / Double(maxDim)
    let nw = max(1, Int(round(Double(w) * scale)))
    let nh = max(1, Int(round(Double(h) * scale)))
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: nw,
        height: nh,
        bitsPerComponent: 8,
        bytesPerRow: nw * 4,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return nil
    }
    ctx.interpolationQuality = .medium
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: nw, height: nh))
    return ctx.makeImage()
}

// MARK: - Vision OCR & Analysis

private struct RecognizedLine {
    let text: String
    let confidence: Float
    // Top-down normalized rect in full image coordinates [0, 1]
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

private func normalizeWhitespace(_ s: String) -> String {
    return s.split(whereSeparator: { $0.isWhitespace }).joined()
}

private func recognizeText(on cgImage: CGImage, yOffsetPx: Int, tileHeightPx: Int, fullHeightPx: Int) -> [RecognizedLine] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = true

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
    } catch {
        return []
    }

    guard let observations = request.results else { return [] }
    var out: [RecognizedLine] = []
    out.reserveCapacity(observations.count)

    let fh = Double(max(1, fullHeightPx))
    let th = Double(max(1, tileHeightPx))

    for obs in observations {
        guard let top = obs.topCandidates(1).first else { continue }
        let str = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !str.isEmpty else { continue }
        let box = obs.boundingBox // Vision bottom-left origin
        let topInTilePx = (1.0 - Double(box.origin.y + box.size.height)) * th
        let heightPx = Double(box.size.height) * th
        let normY = (Double(yOffsetPx) + topInTilePx) / fh
        let normH = heightPx / fh
        out.append(RecognizedLine(
            text: str,
            confidence: top.confidence,
            x: Double(box.origin.x),
            y: normY,
            w: Double(box.size.width),
            h: normH
        ))
    }
    return out
}

private func dedupeLines(_ lines: [RecognizedLine]) -> [RecognizedLine] {
    let sorted = lines.sorted { a, b in
        let cyA = a.y + a.h * 0.5
        let cyB = b.y + b.h * 0.5
        if abs(cyA - cyB) > 0.002 {
            return cyA < cyB
        }
        return a.x < b.x
    }

    var result: [RecognizedLine] = []
    for candidate in sorted {
        let candNorm = normalizeWhitespace(candidate.text)
        let candCY = candidate.y + candidate.h * 0.5
        var replaced = false
        var duplicate = false

        for i in stride(from: result.count - 1, through: max(0, result.count - 6), by: -1) {
            let existing = result[i]
            let existCY = existing.y + existing.h * 0.5
            let minH = max(1e-6, min(existing.h, candidate.h))
            if abs(candCY - existCY) >= 1.2 * minH {
                continue
            }
            // 仅对水平区间有显著重叠的同位置重复行去重（防同一行双列/表格并列相同文字被误删）。
            let xOverlap = min(existing.x + existing.w, candidate.x + candidate.w) - max(existing.x, candidate.x)
            let minW = max(1e-6, min(existing.w, candidate.w))
            if xOverlap / minW < 0.5 {
                continue
            }
            let existNorm = normalizeWhitespace(existing.text)
            let isMatch: Bool
            if candNorm == existNorm {
                isMatch = true
            } else if !candNorm.isEmpty && !existNorm.isEmpty {
                let short = candNorm.count <= existNorm.count ? candNorm : existNorm
                let long = candNorm.count <= existNorm.count ? existNorm : candNorm
                isMatch = long.contains(short) && Double(short.count) / Double(long.count) >= 0.8
            } else {
                isMatch = false
            }

            if isMatch {
                let candBetter = candidate.confidence > existing.confidence ||
                    (candidate.confidence == existing.confidence && candidate.text.count > existing.text.count)
                if candBetter {
                    result[i] = candidate
                    replaced = true
                } else {
                    duplicate = true
                }
                break
            }
        }

        if !replaced && !duplicate {
            result.append(candidate)
        }
    }
    return result
}

private func detectFaceCount(_ image: CGImage) -> Int {
    guard let scaled = downscaleCGImage(image, maxSide: 1024) else { return 0 }
    let request = VNDetectFaceRectanglesRequest()
    let handler = VNImageRequestHandler(cgImage: scaled, options: [:])
    do {
        try handler.perform([request])
    } catch {
        return 0
    }
    return request.results?.count ?? 0
}

private func computeTextCoverage(_ lines: [RecognizedLine]) -> Double {
    let grid = 40
    var cells = [Bool](repeating: false, count: grid * grid)
    for line in lines {
        let x0 = max(0, min(grid - 1, Int(floor(line.x * Double(grid)))))
        let x1 = max(0, min(grid - 1, Int(floor((line.x + line.w) * Double(grid)))))
        let y0 = max(0, min(grid - 1, Int(floor(line.y * Double(grid)))))
        let y1 = max(0, min(grid - 1, Int(floor((line.y + line.h) * Double(grid)))))
        for y in y0...y1 {
            let rowBase = y * grid
            for x in x0...x1 {
                cells[rowBase + x] = true
            }
        }
    }
    var covered = 0
    for c in cells where c { covered += 1 }
    return Double(covered) / Double(grid * grid)
}

private func medianUInt8(_ values: inout [UInt8]) -> Double {
    guard !values.isEmpty else { return 255.0 }
    values.sort()
    let mid = values.count / 2
    if values.count % 2 == 1 {
        return Double(values[mid])
    }
    return (Double(values[mid - 1]) + Double(values[mid])) * 0.5
}

private func computeNonTextVisualRatio(_ image: CGImage, lines: [RecognizedLine]) -> Double {
    let maxSide = 128
    let w = image.width
    let h = image.height
    let maxDim = max(w, h)
    let scale = maxDim > maxSide ? Double(maxSide) / Double(maxDim) : 1.0
    let nw = max(1, Int(round(Double(w) * scale)))
    let nh = max(1, Int(round(Double(h) * scale)))

    var pixels = [UInt8](repeating: 0, count: nw * nh * 4)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
    guard let ctx = CGContext(
        data: &pixels,
        width: nw,
        height: nh,
        bitsPerComponent: 8,
        bytesPerRow: nw * 4,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return 0.0
    }
    ctx.interpolationQuality = .medium
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: nw, height: nh))

    var borderR: [UInt8] = []
    var borderG: [UInt8] = []
    var borderB: [UInt8] = []
    borderR.reserveCapacity(nw * 2 + nh * 2)
    borderG.reserveCapacity(nw * 2 + nh * 2)
    borderB.reserveCapacity(nw * 2 + nh * 2)

    for x in 0..<nw {
        let topIdx = x * 4
        borderR.append(pixels[topIdx])
        borderG.append(pixels[topIdx + 1])
        borderB.append(pixels[topIdx + 2])
        if nh > 1 {
            let botIdx = ((nh - 1) * nw + x) * 4
            borderR.append(pixels[botIdx])
            borderG.append(pixels[botIdx + 1])
            borderB.append(pixels[botIdx + 2])
        }
    }
    if nh > 2 {
        for y in 1..<(nh - 1) {
            let leftIdx = (y * nw) * 4
            borderR.append(pixels[leftIdx])
            borderG.append(pixels[leftIdx + 1])
            borderB.append(pixels[leftIdx + 2])
            if nw > 1 {
                let rightIdx = (y * nw + (nw - 1)) * 4
                borderR.append(pixels[rightIdx])
                borderG.append(pixels[rightIdx + 1])
                borderB.append(pixels[rightIdx + 2])
            }
        }
    }

    let bgR = medianUInt8(&borderR)
    let bgG = medianUInt8(&borderG)
    let bgB = medianUInt8(&borderB)

    // Precompute grayscale for Sobel
    var gray = [Double](repeating: 0.0, count: nw * nh)
    for i in 0..<(nw * nh) {
        let idx = i * 4
        gray[i] = 0.299 * Double(pixels[idx]) + 0.587 * Double(pixels[idx + 1]) + 0.114 * Double(pixels[idx + 2])
    }

    // Expanded text box mask (0.02 margin on each side)
    let expand = 0.02
    var textMask = [Bool](repeating: false, count: nw * nh)
    for line in lines {
        let x0 = max(0, min(nw - 1, Int(floor((line.x - expand) * Double(nw)))))
        let x1 = max(0, min(nw - 1, Int(ceil((line.x + line.w + expand) * Double(nw)))))
        let y0 = max(0, min(nh - 1, Int(floor((line.y - expand) * Double(nh)))))
        let y1 = max(0, min(nh - 1, Int(ceil((line.y + line.h + expand) * Double(nh)))))
        for y in y0...y1 {
            let row = y * nw
            for x in x0...x1 {
                textMask[row + x] = true
            }
        }
    }

    var visualPixels = 0
    let totalPixels = nw * nh

    for y in 0..<nh {
        for x in 0..<nw {
            let pIdx = y * nw + x
            if textMask[pIdx] { continue }

            let idx = pIdx * 4
            let r = Double(pixels[idx])
            let g = Double(pixels[idx + 1])
            let b = Double(pixels[idx + 2])

            let dr = r - bgR
            let dg = g - bgG
            let db = b - bgB
            let dist = sqrt(dr * dr + dg * dg + db * db)
            if dist <= 35.0 { continue }

            let maxC = max(r, max(g, b))
            let minC = min(r, min(g, b))
            let sat = maxC > 0.0 ? (maxC - minC) / maxC : 0.0
            if sat > 0.25 {
                visualPixels += 1
                continue
            }

            if x > 0 && x < nw - 1 && y > 0 && y < nh - 1 {
                let tl = gray[(y - 1) * nw + (x - 1)]
                let tc = gray[(y - 1) * nw + x]
                let tr = gray[(y - 1) * nw + (x + 1)]
                let ml = gray[y * nw + (x - 1)]
                let mr = gray[y * nw + (x + 1)]
                let bl = gray[(y + 1) * nw + (x - 1)]
                let bc = gray[(y + 1) * nw + x]
                let br = gray[(y + 1) * nw + (x + 1)]
                let gx = -tl + tr - 2.0 * ml + 2.0 * mr - bl + br
                let gy = -tl - 2.0 * tc - tr + bl + 2.0 * bc + br
                let grad = sqrt(gx * gx + gy * gy)
                if grad > 45.0 {
                    visualPixels += 1
                }
            }
        }
    }

    return Double(visualPixels) / Double(max(1, totalPixels))
}

private struct OCRResponse: Encodable {
    let text: String
    let lines: [String]
    let charCount: Int
    let lineCount: Int
    let width: Int
    let height: Int
    let textCoverage: Double
    let meanConfidence: Double
    let lowConfidenceRatio: Double
    let faceCount: Int
    let nonTextVisualRatio: Double
    let durationMs: Int
}

private func runOCR(imageData: Data) -> OCRResponse? {
    let startNs = DispatchTime.now().uptimeNanoseconds
    guard let image = renderUprightCGImage(from: imageData) else { return nil }
    let width = image.width
    let height = image.height

    let isTall = height > 2400 && (Double(height) / Double(max(1, width))) > 2.2
    var allLines: [RecognizedLine] = []

    if isTall {
        let tileHeight = 2000
        let overlap = 200
        let step = tileHeight - overlap
        var y = 0
        while y < height {
            let h = min(tileHeight, height - y)
            let cropRect = CGRect(x: 0, y: y, width: width, height: h)
            if let tile = image.cropping(to: cropRect) {
                let tileLines = recognizeText(on: tile, yOffsetPx: y, tileHeightPx: h, fullHeightPx: height)
                allLines.append(contentsOf: tileLines)
            }
            if y + h >= height { break }
            y += step
        }
        allLines = dedupeLines(allLines)
    } else {
        allLines = recognizeText(on: image, yOffsetPx: 0, tileHeightPx: height, fullHeightPx: height)
        allLines = dedupeLines(allLines)
    }

    let lineTexts = allLines.map(\.text)
    let fullText = lineTexts.joined(separator: "\n")
    let charCount = fullText.unicodeScalars.filter { !CharacterSet.whitespacesAndNewlines.contains($0) }.count
    let lineCount = allLines.count

    let meanConfidence: Double
    let lowConfidenceRatio: Double
    if lineCount > 0 {
        let confSum = allLines.reduce(0.0) { $0 + Double($1.confidence) }
        meanConfidence = confSum / Double(lineCount)
        let lowCount = allLines.filter { $0.confidence < 0.5 }.count
        lowConfidenceRatio = Double(lowCount) / Double(lineCount)
    } else {
        meanConfidence = 0.0
        lowConfidenceRatio = 0.0
    }

    let textCoverage = computeTextCoverage(allLines)
    let faceCount = detectFaceCount(image)
    let nonTextVisualRatio = computeNonTextVisualRatio(image, lines: allLines)
    let durationMs = Int((DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000)

    return OCRResponse(
        text: fullText,
        lines: lineTexts,
        charCount: charCount,
        lineCount: lineCount,
        width: width,
        height: height,
        textCoverage: textCoverage,
        meanConfidence: meanConfidence,
        lowConfidenceRatio: lowConfidenceRatio,
        faceCount: faceCount,
        nonTextVisualRatio: nonTextVisualRatio,
        durationMs: durationMs
    )
}

// MARK: - Connection Handler

private func handleConnection(_ fd: Int32) {
    autoreleasepool {
        defer {
            Darwin.close(fd)
            activeConnections.release()
        }

        let req: ParsedRequest
        switch readHTTPRequest(fd) {
        case .success(let parsed):
            req = parsed
        case .failure(.timeout):
            sendJSONError(fd, status: 408, reason: "Request Timeout", code: "timeout")
            return
        case .failure(.unauthorized):
            sendJSONError(fd, status: 401, reason: "Unauthorized", code: "unauthorized")
            return
        case .failure(.lengthRequired):
            sendJSONError(fd, status: 411, reason: "Length Required", code: "length_required")
            return
        case .failure(.headerTooLarge):
            sendJSONError(fd, status: 413, reason: "Payload Too Large", code: "header_too_large")
            return
        case .failure(.payloadTooLarge):
            sendJSONError(fd, status: 413, reason: "Payload Too Large", code: "payload_too_large")
            return
        case .failure(.badRequest):
            sendJSONError(fd, status: 400, reason: "Bad Request", code: "bad_request")
            return
        case .failure(.closed):
            return
        }

        if req.path == "/health" {
            guard req.method == "GET" else {
                sendJSONError(fd, status: 405, reason: "Method Not Allowed", code: "method_not_allowed")
                return
            }
            let authCfg = !ocrToken.isEmpty
            let body = Data("{\"ok\":true,\"authConfigured\":\(authCfg ? "true" : "false"),\"engine\":\"apple-vision\"}".utf8)
            sendResponse(fd, status: 200, reason: "OK", body: body)
            return
        }

        if req.path == "/ocr" {
            guard req.method == "POST" else {
                sendJSONError(fd, status: 405, reason: "Method Not Allowed", code: "method_not_allowed")
                return
            }
            guard isAuthorized(req.headers) else {
                sendJSONError(fd, status: 401, reason: "Unauthorized", code: "unauthorized")
                return
            }
            guard !req.body.isEmpty else {
                sendJSONError(fd, status: 400, reason: "Bad Request", code: "empty_body")
                return
            }

            guard visionWaiting.tryAcquire() else {
                sendJSONError(fd, status: 429, reason: "Too Many Requests", code: "queue_full")
                return
            }
            let waitResult = visionSemaphore.wait(timeout: .now() + visionWaitTimeoutSec)
            visionWaiting.release()

            guard waitResult == .success else {
                sendJSONError(fd, status: 429, reason: "Too Many Requests", code: "busy")
                return
            }
            defer { visionSemaphore.signal() }

            guard let result = runOCR(imageData: req.body),
                  let encoded = try? JSONEncoder().encode(result) else {
                sendJSONError(fd, status: 400, reason: "Bad Request", code: "invalid_image")
                return
            }
            sendResponse(fd, status: 200, reason: "OK", body: encoded)
            return
        }

        sendJSONError(fd, status: 404, reason: "Not Found", code: "not_found")
    }
}

// MARK: - Server Entry

signal(SIGPIPE, SIG_IGN)

let serverFD = Darwin.socket(AF_INET, SOCK_STREAM, 0)
guard serverFD >= 0 else {
    fputs("failed to create socket\n", stderr)
    exit(1)
}

var yes: Int32 = 1
_ = setsockopt(serverFD, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

var addr = sockaddr_in()
addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
addr.sin_family = sa_family_t(AF_INET)
addr.sin_port = ocrPort.bigEndian
addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

let bindResult = withUnsafePointer(to: &addr) { ptr in
    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
        Darwin.bind(serverFD, saPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
    }
}
guard bindResult == 0 else {
    fputs("failed to bind 127.0.0.1:\(ocrPort) (errno=\(errno))\n", stderr)
    exit(1)
}

guard Darwin.listen(serverFD, 64) == 0 else {
    fputs("failed to listen (errno=\(errno))\n", stderr)
    exit(1)
}

fputs("yugang-ocr listening on 127.0.0.1:\(ocrPort) authConfigured=\(!ocrToken.isEmpty)\n", stderr)
fflush(stderr)

let queue = DispatchQueue(label: "com.yugang.ocr.workers", attributes: .concurrent)

while true {
    var clientAddr = sockaddr()
    var clientLen = socklen_t(MemoryLayout<sockaddr>.size)
    let clientFD = Darwin.accept(serverFD, &clientAddr, &clientLen)
    if clientFD < 0 {
        if errno == EINTR { continue }
        continue
    }

    guard activeConnections.tryAcquire() else {
        sendJSONError(clientFD, status: 429, reason: "Too Many Requests", code: "too_many_connections")
        Darwin.close(clientFD)
        continue
    }

    queue.async {
        handleConnection(clientFD)
    }
}
