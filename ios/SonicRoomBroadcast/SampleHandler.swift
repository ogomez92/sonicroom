import ReplayKit

/// ReplayKit broadcast entry point. When the user starts a system-audio broadcast from the
/// in-call share button, iOS spins up this extension in its own process and streams the
/// device's screen + audio here. We ignore video and the mic, keep only the **app/system
/// audio**, and pump it into a `SharePublisher` that joins the room and produces a stereo
/// `share` track.
///
/// The room context (instance / room / display name / admission token) arrives out-of-band
/// via the App Group (`SharedConfig`), written by the main app while it's in a call.
final class SampleHandler: RPBroadcastSampleHandler, @unchecked Sendable {

    private nonisolated(unsafe) var sharePublisher: SharePublisher?
    private nonisolated(unsafe) var audioAppCount = 0

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        shareLog.log("broadcastStarted")
        guard let config = SharedConfig.read(), config.active else {
            shareLog.error("broadcastStarted: no active SharedConfig — not in a call?")
            finishBroadcastWithError(
                NSError(
                    domain: "SonicRoom", code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "Join a SonicRoom call first, then start sharing audio."]))
            return
        }

        Task { @MainActor in
            let publisher = SharePublisher()
            self.sharePublisher = publisher
            // The room watcher (separate process, outlives the host app) asks us to end the
            // broadcast when the call ends, so the share peer doesn't linger as a zombie.
            publisher.onRoomEnded = { [weak self] in
                self?.finishBroadcastWithError(
                    NSError(
                        domain: "SonicRoom", code: 0,
                        userInfo: [NSLocalizedDescriptionKey: "The SonicRoom call ended."]))
            }
            do {
                try await publisher.start(config: config)
            } catch {
                shareLog.error(
                    "broadcastStarted: publisher.start failed — \(error.localizedDescription, privacy: .public)")
                self.sharePublisher = nil
                self.finishBroadcastWithError(error)
            }
        }
    }

    override func processSampleBuffer(
        _ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType
    ) {
        // Only the app/system audio feeds the share track. Video and the mic are dropped.
        guard sampleBufferType == .audioApp else { return }
        if audioAppCount == 0 { shareLog.log("processSampleBuffer: first .audioApp buffer from ReplayKit") }
        audioAppCount += 1
        sharePublisher?.feed(sampleBuffer)
    }

    override func broadcastPaused() {}
    override func broadcastResumed() {}

    override func broadcastFinished() {
        shareLog.log("broadcastFinished")
        let publisher = self.sharePublisher
        self.sharePublisher = nil
        // ReplayKit kills this process right after this method returns, so the async teardown
        // must finish *now* — otherwise the socket.io disconnect never flushes and the server
        // keeps the share peer alive (zombie) until a ping timeout. These callbacks run off the
        // main thread, so blocking here is safe; the bounded wait guards against a hang.
        let done = DispatchSemaphore(value: 0)
        Task { @MainActor in
            await publisher?.stopAndFlush()
            done.signal()
        }
        _ = done.wait(timeout: .now() + 2.0)
    }
}
