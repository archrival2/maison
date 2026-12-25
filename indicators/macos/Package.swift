// swift-tools-version:5.10
// Maison's menu-bar indicator for macOS 14+. Built on the pool as a Maison job (build.sh), never on a
// user's machine; signing needs the owner's certificates.
import PackageDescription

let package = Package(
    name: "MaisonIndicator",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(name: "MaisonIndicator", path: "Sources/MaisonIndicator"),
    ]
)
