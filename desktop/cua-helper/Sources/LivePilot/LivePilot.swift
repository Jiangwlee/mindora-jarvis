import AppKit
import ApplicationServices

// The Harness helper owns TCC permissions. Keep operation arguments nested so an AX
// handle or card identifier can never overwrite the JSON Lines request id.
enum Router {
    static var screenLocked: Bool {
        guard let d = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        if let b = d["CGSSessionScreenIsLocked"] as? Bool { return b }
        return (d["CGSSessionScreenIsLocked"] as? Int ?? 0) != 0
    }
    /// Bridges an async capture into the synchronous background handler.
    private static func awaitSync(_ body: @escaping () async throws -> [String: Any]) throws -> [String: Any] {
        let sem = DispatchSemaphore(value: 0)
        var result: Result<[String: Any], Error> = .failure(HandsError.bad("timeout"))
        Task.detached { do { result = .success(try await body()) } catch { result = .failure(error) }; sem.signal() }
        _ = sem.wait(timeout: .now() + 20)
        switch result {
        case .success(let d): return d
        case .failure(let e as HandsError): throw e
        case .failure(let e): throw HandsError(code: "capture_failed", message: e.localizedDescription)
        }
    }

    static func perform(_ c: Ctx) throws -> Any {
        let m = try c.reqStr("method")
        let p = c.args.dict("params") ?? [:]
        let hands = Hands.shared
        switch m {
        case "sys.status":
            return onMainSync { ["ax": AX.trusted, "screen": CGPreflightScreenCaptureAccess(),
                "locked": screenLocked, "hands": hands.enabled, "pointer": Geo.mouse().jsonArray,
                "group_input": String(hands.physicalInput),
                "displays": NSScreen.screens.map { ["frame": Geo.toCG($0.frame).jsonArray, "visible": Geo.visibleFrame(of: $0).jsonArray] }] as [String: Any] }
        case "hands.begin":
            if !c.dry { hands.beginTask(); onMainSync { startMonitor() } }
            return ["ok":true]
        case "hands.end":
            if !c.dry { hands.endTask(); onMainSync { stopMonitor() } }
            return ["ok":true]
        case "hands.cancel":
            if !c.dry { hands.interrupt(.cancel) }
            return ["ok":true]
        default: break
        }
        guard !screenLocked else { throw HandsError(code: "locked", message: "Screen is locked") }
        switch m {
        case "see.target":
            guard let frame = Target.parse(p["target"])?.resolve() else { throw HandsError.stale() }
            return ["frame": frame.jsonArray]
        case "ui.card", "ui.cards", "ui.card_health", "ui.card_read", "ui.card_patch", "ui.card_close":
            if c.dry && ["ui.card", "ui.card_patch", "ui.card_close"].contains(m) {
                throw HandsError.bad("card mutations are disabled during dry runs")
            }
            return try awaitSync { try await LiveCards.shared.call(m, p) }
        case "see.windows":
            let wins = Windows.list(titles: p.bool("titles") ?? true)
            return ["windows": wins.map { $0.json }, "pointer": Geo.mouse().jsonArray]
        case "see.window":
            guard let value = p.int("win"), let id = CGWindowID(exactly: value), let w = Windows.info(id) else { throw HandsError.stale("window") }
            var result = w.json
            if p.bool("skydive_layout") == true {
                result["layout_ready"] = Windows.layoutWindow(w) != nil
            }
            return result
        case "see.frontmost":
            var front = Windows.frontmost()
            if p.bool("skydive_document") == true, let pid = front.int("pid"),
               let w = front["window"] as? [String: Any], let id = w.int("win"),
               let focused = AX.element(AX.app(pid_t(pid)), kAXFocusedWindowAttribute),
               AX.frame(focused) == Windows.frame(of: CGWindowID(id)),
               let name = AX.fileName(focused, attribute: kAXDocumentAttribute) {
                front["document_name"] = name
            }
            if p.bool("skydive") == true, let f = AX.focusedElement() {
                // richer focused-element info for the LivePilot planner (selection, full value length, title/desc)
                var fd = AX.describe(f)
                if AX.protected(f) || Synth.secureInputActive {
                    front["focused"] = ["subrole": "AXSecureTextField"]
                    return front
                }
                if let sel = AX.selectedText() { fd["selected_text"] = String(sel.prefix(2000)) }
                if let r = AX.selectedRange(f) { fd["range"] = r }
                if let v = AX.string(f, kAXValueAttribute) { fd["value_len"] = v.count }
                fd["title"] = AX.string(f, kAXTitleAttribute) ?? ""
                fd["desc"] = AX.string(f, kAXDescriptionAttribute) ?? ""
                front["focused"] = fd
            }
            return front
        case "see.ax_elements":
            return AXDump.dump(target: Target.parse(p["target"]), maxNodes: p.int("max_nodes") ?? 700,
                               maxDepth: p.int("max_depth") ?? 18)
        case "see.screenshot", "see.ocr":
            guard #available(macOS 14, *) else { throw HandsError.bad("screenshot needs macOS 14+") }
            return try awaitSync {
                let r: CGRect
                if let t = Target.parse(p["target"]) {
                    guard let rr = t.resolve() else { throw HandsError.stale() }
                    r = rr.width < 4 ? rr.insetBy(dx: -200, dy: -150) : rr
                } else {
                    guard let s = Geo.screen(containing: Geo.mouse()) else { throw HandsError.stale("screen") }
                    r = Geo.toCG(s.frame)
                }
                guard Capture.permitted else { throw HandsError(code: "no_permission", message: "Screen Recording permission not granted") }
                if m == "see.ocr" {
                    let lines = try await Capture.ocr(r)
                    return ["lines": lines, "rect": r.jsonArray]
                }
                let hideCursor = p.bool("skydive_hide_cursor") == true
                let shot = try await Capture.region(r, maxDim: CGFloat(p.num("max_dim") ?? 1568),
                                                    includeSelf: p.bool("include_self") ?? false, showCursor: !hideCursor)
                var result: [String: Any] = ["jpeg_b64": shot.jpeg.base64EncodedString(), "rect": shot.rect.jsonArray,
                                             "pixels": [shot.pixelSize.width, shot.pixelSize.height]]
                if hideCursor { result["cursor_hidden"] = true }
                return result
            }

        default:
            let supported: Set<String> = ["act.open", "act.key", "act.type", "act.press", "act.set_value",
                "act.click", "act.scroll", "act.drag", "act.move", "act.window_frame", "act.window_tile",
                "act.window_close", "act.window_fullscreen", "act.window_min", "act.screenshot"]
            guard supported.contains(m) else { throw HandsError.bad("Unknown LivePilot method") }
            if c.dry { return ["dry":true, "method":m, "ok":true] as [String:Any] }
            let sem = DispatchSemaphore(value: 0)
            var response: Result<[String:Any], HandsError> = .failure(.cancelled)
            hands.run(m, p) { response = $0; sem.signal() }
            sem.wait()
            return try response.get()
        }
    }

    private static var monitor: Any?
    private static var distance: CGFloat = 0
    private static var since: CFTimeInterval = 0
    private static func stopMonitor() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }
    private static func startMonitor() {
        guard monitor == nil else { return }
        monitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged, .rightMouseDragged, .scrollWheel, .keyDown]) { e in
            guard !Synth.isSynthetic(e.cgEvent) else { return }
            let hands = Hands.shared
            if e.type == .mouseMoved || e.type == .leftMouseDragged || e.type == .rightMouseDragged {
                let now = CACurrentMediaTime()
                if now - since > 0.15 { since = now; distance = 0 }
                distance += hypot(e.deltaX, e.deltaY)
                if distance <= 6 { return }
            }
            hands.notePhysicalInput()
            if e.type != .keyDown { hands.noteUserMouse() }
            let cancel = e.type == .keyDown && e.keyCode == 53
            hands.interrupt(cancel ? .cancel : .user)
            stopMonitor()
            emit(["livepilotInterrupt": cancel ? "cancel" : "user"])
        }
    }
}

func opLivePilot(_ ctx: Ctx) throws -> Any {
    do { return try Router.perform(ctx) }
    catch let e as HandsError { throw CuaError(e.code, e.message) }
}
