// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "QuillFluid",
    platforms: [.macOS(.v15)],
    dependencies: [
        .package(url: "https://github.com/altic-dev/FluidAudio.git",
                 revision: "67146142b7bdd011b456125eb571fd7b567a038b")
    ],
    targets: [.executableTarget(name: "QuillFluid", dependencies: [
        .product(name: "FluidAudio", package: "FluidAudio")
    ])]
)
