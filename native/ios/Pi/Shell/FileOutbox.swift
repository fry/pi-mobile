import UIKit

/// A file from the page on its way to the share sheet (BRIDGE.md `file.*`): the page sends it piece by piece into a
/// temporary file, which the sheet offers to Files and other apps. One file at a time; a new one replaces an
/// unfinished one, and the copy is deleted when the sheet closes.
@MainActor
final class FileOutbox {
    static let shared = FileOutbox()

    struct Failure: LocalizedError, Equatable {
        let errorDescription: String?
        static let broken = Failure(errorDescription: "The file didn't arrive whole. Try again.")
        static let tooLarge = Failure(errorDescription: "This file is too large for the phone.")
        static let hidden = Failure(errorDescription: "Open pi to save this file.")
    }

    /// The computer's own limit (src/files.ts MAX_FILE).
    static let max = 100_000_000

    private struct Item {
        let id: String
        let url: URL
        let handle: FileHandle
        let size: Int
        var written = 0
    }

    private let dir: URL
    private var item: Item?
    /// Shows the share sheet and returns once it has closed.
    var present: @MainActor (URL) async throws -> Void = { try await FileOutbox.shareSheet($0) }

    init(dir: URL = FileManager.default.temporaryDirectory.appending(path: "files")) { self.dir = dir }

    func start(name: String, size: Int) throws -> String {
        guard (0...Self.max).contains(size) else { throw Failure.tooLarge }
        drop()
        // Copies left by a run that ended with the sheet open.
        try? FileManager.default.removeItem(at: dir)
        let id = UUID().uuidString
        let folder = dir.appending(path: id)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appending(path: Self.safeName(name))
        try Data().write(to: url, options: .completeFileProtectionUnlessOpen)
        item = Item(id: id, url: url, handle: try FileHandle(forWritingTo: url), size: size)
        return id
    }

    func data(id: String, base64: String) throws {
        guard var it = item, it.id == id, let bytes = Data(base64Encoded: base64), it.written + bytes.count <= it.size else { throw Failure.broken }
        try it.handle.write(contentsOf: bytes)
        it.written += bytes.count
        item = it
    }

    func share(id: String) async throws {
        guard let it = item, it.id == id, it.written == it.size else { throw Failure.broken }
        try it.handle.close()
        defer { cancel(id: id) }
        try await present(it.url)
    }

    func cancel(id: String) {
        if item?.id == id { drop() }
    }

    private func drop() {
        guard let it = item else { return }
        item = nil
        try? it.handle.close()
        try? FileManager.default.removeItem(at: it.url.deletingLastPathComponent())
    }

    /// The last part of `name` without characters a file system could trip over; the extension stays.
    static func safeName(_ name: String) -> String {
        let last = name.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
        var base = String(String.UnicodeScalarView(last.unicodeScalars.map { $0.value < 32 || $0.value == 127 || $0 == ":" ? "_" : $0 }))
        base = String(base.trimmingCharacters(in: .whitespaces).drop { $0 == "." })
        guard !base.isEmpty else { return "File" }
        guard base.utf8.count > 200 else { return base }
        let ext = (base as NSString).pathExtension
        // A character can take many bytes: cut until the name fits the file system's 255.
        var stem = String((base as NSString).deletingPathExtension.prefix(60))
        while stem.utf8.count > 200 { stem.removeLast() }
        return ext.isEmpty || ext.utf8.count > 16 ? stem : "\(stem).\(ext)"
    }

    private static func shareSheet(_ url: URL) async throws {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
        guard let root = scene?.keyWindow?.rootViewController else { throw Failure.hidden }
        let top = sequence(first: root, next: \.presentedViewController).reversed().first ?? root
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            // Called once the sheet is gone: after an app took the file, or when the user closed it.
            sheet.completionWithItemsHandler = { _, _, _, _ in c.resume() }
            // Running on an iPad, the sheet is a popover and needs a place to point at.
            sheet.popoverPresentationController?.sourceView = top.view
            sheet.popoverPresentationController?.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.maxY, width: 0, height: 0)
            top.present(sheet, animated: true)
        }
    }
}
