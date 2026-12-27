# Live monitor video preview

The floating Agent Core preview can use a continuous Android MediaProjection stream instead of periodic JPEG snapshots.

## Enable it

1. Open DroidPod Parallel and go to the Agent Core card on Home.
2. Tap **تفعيل بث الفيديو المستمر**.
3. The app requests the entire default display on Android 14+; approve Android's full-screen sharing dialog. Do not choose a single app. Android also shows an ongoing foreground-service notification while the stream is active.
4. Return to an ordinary app. The preview tile switches from its JPEG fallback to an ImageReader backed by a MediaProjection VirtualDisplay. The app reads real RGBA frames, checks frame brightness and inter-frame change, and renders them in the preview at up to 25 frames per second.
5. The tile reports the measured frame rate. The Agent Core monitor endpoint also reports `previewVideoActive`, `previewVideoPaused`, `previewVideoFps`, `previewVideoFrameCount`, `previewVideoMeanLuma` and `previewVideoMeanDiff`. These values come from decoded frames, not UI surface callbacks.

Tap **إيقاف بث الفيديو** to stop the projection and remove the foreground notification.

## Safety and fallback

- Consent is requested locally by the owner; MCP and Agent Core cannot start a projection or accept the Android consent dialog remotely.
- The video service is `mediaProjection` foreground service and is not restarted automatically with a stale projection token.
- The preview overlay uses `FLAG_SECURE`, preventing the mirrored screen from feeding the preview tile back into itself.
- Output pauses and the tile is hidden when the device is locked/off/paused, or a protected app, DroidPod, ChatGPT, Android System UI or an installer/permission UI is foreground.
- If permission is denied or the video service is stopped, the existing periodic JPEG preview remains available as a fallback.
- The three-second JPEG observation remains a separate feed for Agent Core/ChatGPT monitor data; the floating tile itself receives continuous frames through the TextureView surface while video mode is active.
