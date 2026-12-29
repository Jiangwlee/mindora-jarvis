// Development compatibility for installed macOS shells predating cua-overlay-*.
// New shells already host /overlay in Tauri. Use only one host at a time.
import AppKit
import WebKit

final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

final class OverlayHost: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    let port: Int
    var panels = [OverlayPanel]()
    init(port: Int) { self.port = port }

    func applicationDidFinishLaunching(_ notification: Notification) {
        FileHandle.standardInput.readabilityHandler = { pipe in
            if pipe.availableData.isEmpty {
                pipe.readabilityHandler = nil
                DispatchQueue.main.async { NSApp.terminate(nil) }
            }
        }
        rebuild()
    }
    func applicationDidChangeScreenParameters(_ notification: Notification) { rebuild() }
    func rebuild() {
        for panel in panels { panel.orderOut(nil); panel.close() }
        panels.removeAll()
        guard let top = NSScreen.screens.first?.frame.maxY else { return }
        for screen in NSScreen.screens {
            let r = screen.frame
            let panel = OverlayPanel(contentRect: r, styleMask: [.borderless, .nonactivatingPanel],
                                     backing: .buffered, defer: false)
            panel.isReleasedWhenClosed = false
            panel.backgroundColor = .clear
            panel.isOpaque = false
            panel.hasShadow = false
            panel.hidesOnDeactivate = false
            panel.canHide = false
            panel.ignoresMouseEvents = true
            panel.level = .statusBar
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            let view = WKWebView(frame: CGRect(origin: .zero, size: r.size), configuration: config)
            view.setValue(false, forKey: "drawsBackground")
            view.navigationDelegate = self
            panel.contentView = view
            panels.append(panel)
            let base = "http://127.0.0.1:\(port)/overlay"
            let query = "ox=\(r.minX)&oy=\(top-r.maxY)&w=\(r.width)&h=\(r.height)"
            if let url = URL(string: "\(base)?\(query)") {
                view.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
            }
        }
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url
        let local = url?.scheme == "http" && url?.host == "127.0.0.1" && url?.port == port && url?.path == "/overlay"
        decisionHandler(local ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let panel = webView.window as? OverlayPanel, panels.contains(panel) else { return }
        panel.orderFrontRegardless()
        print("[overlay] loaded \(panel.frame), passthrough=\(panel.ignoresMouseEvents)")
        fflush(stdout)
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }
}

guard CommandLine.arguments.count == 2, let port = Int(CommandLine.arguments[1]), (1...65535).contains(port) else { exit(2) }
let app = NSApplication.shared
let host = OverlayHost(port: port)
app.setActivationPolicy(.accessory)
app.delegate = host
app.run()
