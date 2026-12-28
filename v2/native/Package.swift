// swift-tools-version: 6.2
import PackageDescription

// `Core/SmithersCore.xcframework` is the Zig client core. `./build-core.sh` makes it.
let package = Package(
  name: "Smithers",
  platforms: [.macOS(.v15), .iOS(.v18)],
  products: [.executable(name: "Smithers", targets: ["Smithers"]), .library(name: "SmithersKit", targets: ["SmithersKit"])],
  // From 1.19 a build plugin of SwiftTerm hangs SwiftPM on a busy computer.
  dependencies: [.package(url: "https://github.com/migueldeicaza/SwiftTerm", .upToNextMinor(from: "1.18.0"))],
  targets: [
    .binaryTarget(name: "SmithersCore", path: "Core/SmithersCore.xcframework"),
    .target(name: "SmithersKit", dependencies: ["SmithersCore"]),
    .executableTarget(name: "Smithers", dependencies: ["SmithersKit", "SwiftTerm"], resources: [.copy("Resources")], swiftSettings: [.swiftLanguageMode(.v6)]),
    .testTarget(name: "SmithersTests", dependencies: ["Smithers", "SmithersKit"], exclude: ["judge.sh"], swiftSettings: [.swiftLanguageMode(.v6)]),
    .testTarget(name: "SmithersKitTests", dependencies: ["SmithersKit"]),
  ]
)
