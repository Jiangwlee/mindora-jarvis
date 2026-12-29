import AppKit
import WebKit

// The card renderer lives in a non-persistent WebView. There is no service,
// network, file, arbitrary navigation or tool invocation bridge to the host.
@MainActor final class LiveCards: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    static let shared = LiveCards()
    @MainActor private final class Card {
        let panel: NSPanel
        let web: WKWebView
        let glass = NSVisualEffectView()
        var title = ""
        var version = UUID().uuidString
        var loaded = false
        init(_ web: WKWebView) {
            self.web = web
            panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 380, height: 160),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            panel.level = .floating
            panel.isReleasedWhenClosed = false
            panel.hidesOnDeactivate = false
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.hasShadow = false
            let root = NSView(frame: panel.frame)
            glass.frame = root.bounds
            glass.autoresizingMask = [.width, .height]
            glass.blendingMode = .behindWindow
            glass.material = .popover
            glass.state = .active
            glass.isHidden = true
            root.addSubview(glass)
            web.setValue(false, forKey: "drawsBackground")
            web.underPageBackgroundColor = .clear
            web.frame = root.bounds
            web.autoresizingMask = [.width, .height]
            root.addSubview(web)
            panel.contentView = root
        }

        // Only default glass cards need a native backdrop. Custom fills and
        // transparent canvases must composite directly onto the desktop.
        func updateBackdrop(_ spec: [String: Any]) {
            let style = spec.dict("style") ?? [:]
            let free = ["widget", "fullscreen"].contains(spec.str("kind") ?? "panel")
            let background = style.str("background") ?? (free ? "none" : "glass")
            glass.isHidden = background != "glass"
            guard !glass.isHidden else { return }
            let cssRadius = style.str("radius")?.replacingOccurrences(of: "px", with: "")
            let radius = CGFloat(min(120, max(0, style.num("radius") ?? cssRadius.flatMap(Double.init) ?? 22)))
            // Stretch the center, not the corner arcs, on resize.
            let side = 2 * radius + 2
            let mask = NSImage(size: NSSize(width: side, height: side), flipped: false) { rect in
                NSColor.white.setFill()
                NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
                return true
            }
            mask.capInsets = NSEdgeInsets(top: radius, left: radius, bottom: radius, right: radius)
            mask.resizingMode = .stretch
            glass.maskImage = mask
        }
    }
    private var cards: [String: Card] = [:]
    private let html = """
    <!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; frame-src about:; base-uri 'none'; form-action 'none'">
    <style>\(GenieAssets.css)</style><div id="root"></div><script>\(GenieAssets.js)</script>
    """

    func frame(_ id: String) -> CGRect? { cards[id].map { Geo.toCG($0.panel.frame) } }

    private func close(_ id: String) {
        guard let card = cards.removeValue(forKey: id) else { return }
        card.web.configuration.userContentController.removeScriptMessageHandler(forName: "genie")
        card.panel.close()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.request.url?.scheme == "about" ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let card = cards.values.first(where: { $0.web === webView }) else { return }
        card.loaded = true
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let data = message.body as? [String: Any],
              let (id, card) = cards.first(where: { $0.value.web === message.webView }) else { return }
        let panel = card.panel
        switch data.str("type") {
        case "close": close(id)
        case "drag":
            panel.setFrameOrigin(NSPoint(x: panel.frame.minX + (data.num("dx") ?? 0), y: panel.frame.minY - (data.num("dy") ?? 0)))
        case "size":
            guard let screen = panel.screen ?? NSScreen.main, let w = data.num("w"), let h = data.num("h"), w > 40, h > 25 else { return }
            let area = screen.visibleFrame
            let size = NSSize(width: min(w, area.width), height: min(h, area.height))
            let pos = NSPoint(x: max(area.minX, min(area.maxX - size.width, panel.frame.maxX - size.width)),
                              y: max(area.minY, min(area.maxY - size.height, panel.frame.maxY - size.height)))
            panel.setFrame(NSRect(origin: pos, size: size), display: true)
        default: break
        }
    }

    private func script(_ web: WKWebView, _ body: String, arguments: [String: Any]) async throws -> Any? {
        try await withCheckedThrowingContinuation { continuation in
            web.callAsyncJavaScript(body, arguments: arguments, in: nil, in: .page) { result in
                continuation.resume(with: result)
            }
        }
    }

    func call(_ method: String, _ p: [String: Any]) async throws -> [String: Any] {
        let id = p.str("id") ?? "c_" + UUID().uuidString
        if method == "ui.cards" {
            return ["cards": cards.map { ["id": $0.key, "title": $0.value.title] }]
        }
        if method == "ui.card_close" {
            let ids = p["keep"] != nil ? Array(cards.keys) : [id].filter { cards[$0] != nil }
            for cid in ids { close(cid) }
            return ["ok": true, "closed": ids.count, "remaining": cards.count]
        }
        if method == "ui.card", var spec = p.dict("card") {
            // Keep a close button and avoid advertising Genie-only services or persistence.
            spec["chrome"] = true; spec["tools"] = false; spec["chips"] = false
            if cards[id] == nil {
                guard p["id"] == nil, cards.count < 24 else { throw HandsError.bad("invalid card or card limit") }
                let config = WKWebViewConfiguration()
                config.websiteDataStore = .nonPersistent()
                config.userContentController.add(self, name: "genie")
                let web = WKWebView(frame: .zero, configuration: config)
                let card = Card(web)
                cards[id] = card
                let area = NSScreen.main?.visibleFrame ?? .zero
                let offset = CGFloat(cards.count % 8) * 24
                card.panel.setFrameTopLeftPoint(NSPoint(x: area.maxX - 408 - offset, y: area.maxY - 20 - offset))
                web.navigationDelegate = self
                web.loadHTMLString(html, baseURL: nil)
            }
            guard let card = cards[id] else { throw HandsError.stale() }
            card.version = UUID().uuidString
            card.title = spec.str("title") ?? ""
            for _ in 0..<200 where !card.loaded { try await Task.sleep(nanoseconds: 25_000_000) }
            guard card.loaded, cards[id] === card, !Router.screenLocked else { close(id); throw HandsError.stale() }
            do {
                _ = try await script(card.web, "GenieUI.init('card', 0); GenieUI.renderVersion(payload); GenieUI.reveal();",
                    arguments: ["payload": ["renderID": card.version, "spec": spec] as [String: Any]])
            } catch { close(id); throw error }
            card.updateBackdrop(spec)
            card.panel.orderFrontRegardless()
            let transient = spec.bool("transient") == true || spec.str("dock") == "discard"
            if let ttl = spec.num("ttl") ?? (transient ? 8 : nil), ttl > 0 {
                let version = card.version
                DispatchQueue.main.asyncAfter(deadline: .now() + min(ttl, 3600)) { [weak self] in
                    if self?.cards[id]?.version == version { self?.close(id) }
                }
            }
            return ["id": id, "ok": true]
        }
        guard let card = cards[id] else { return ["id": id, "shown": false] }
        if method == "ui.card_patch", let ops = p["ops"] as? [Any] {
            _ = try await script(card.web, "GenieUI.patch(ops)", arguments: ["ops": ops])
            return ["id": id, "ok": true]
        }
        if method == "ui.card_health" {
            let health = try await card.web.evaluateJavaScript("GenieUI.health()")
            return ["shown": card.panel.isVisible, "state": "shown", "health": health ?? [:]]
        }
        guard method == "ui.card_read" else { throw HandsError.bad("invalid card method") }
        let preview = p.bool("preview") == true
        let result = try await script(card.web, "return GenieUI.readCard('', offset, preview)",
            arguments: ["offset": p.int("offset") ?? 0, "preview": preview])
        guard var receipt = result as? [String: Any], receipt.str("renderID") == card.version else {
            return ["id": id, "shown": true, "pending": true]
        }
        card.title = receipt.str("title") ?? card.title
        if preview && receipt.bool("canPreview") == true {
            let image = try await card.web.takeSnapshot(configuration: nil)
            if let data = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: data),
               let png = bitmap.representation(using: .png, properties: [:]), png.count < 3_000_000 {
                receipt["preview"] = png.base64EncodedString()
            }
        }
        guard !Router.screenLocked, cards[id] === card else { throw HandsError.stale() }
        receipt["shown"] = card.panel.isVisible; receipt["id"] = id; receipt["state"] = "shown"
        return receipt
    }
}
