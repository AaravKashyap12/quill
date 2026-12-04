import FluidAudio
import Foundation

// Quill supplies mono 16 kHz Float32 PCM over a private pipe.
do {
    guard CommandLine.arguments.count == 2 else { exit(2) }
    let input = try FileHandle.standardInput.readToEnd() ?? Data()
    guard input.count.isMultiple(of: MemoryLayout<Float>.size) else { exit(2) }
    if input.isEmpty { exit(0) }
    var samples = [Float](repeating: 0, count: max(16_000, input.count / MemoryLayout<Float>.size))
    _ = samples.withUnsafeMutableBytes { input.copyBytes(to: $0) }
    let directory = URL(fileURLWithPath: CommandLine.arguments[1])
    let models = try await AsrModels.loadLocalOnly(from: directory, version: .fluidParakeetPro)
    let manager = AsrManager()
    try await manager.initialize(models: models)
    let result = try await manager.transcribe(samples)
    FileHandle.standardOutput.write(Data(result.text.utf8))
} catch {
    FileHandle.standardError.write(Data("Fluid Speech Pro could not transcribe this recording.\n".utf8))
    exit(1)
}
