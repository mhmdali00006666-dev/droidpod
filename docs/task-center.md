# Task Center and Monitoring Wall

DroidPod Parallel can open the phone-local Task Center companion from its Home screen.

- **Task Manager** provides ten task slots, a FIFO queue, pause/resume/cancel states, and bounded worker concurrency (three background tasks, two independent browser workers, and one exclusive physical-phone screen lease).
- **Monitoring Wall** displays each task's state, worker messages, events, progress, an external browser-session link, and the last real screen image submitted by its worker. It is a task monitor, not a CCTV camera or an automatic screen recorder.

## Local companion service

The companion runs in Termux as a separate Node.js process and binds only to 127.0.0.1:8789. DroidPod's WebView allows only that exact loopback origin; it does not proxy the companion through Tailscale Funnel. External browser-session links are opened outside the WebView and must use HTTPS.

The Task Center is started at Android boot by the existing Termux:Boot hook. If it is unavailable, open **Task Center** in DroidPod and use **Start local service**. The action invokes the fixed local start script through Termux's explicit RUN_COMMAND service; it does not accept an arbitrary command from a worker or remote MCP caller.

The dashboard asks for its local owner key on first use. Obtain it on the phone in Termux with the command below:

    cd "$HOME/droidpod-task-center"
    ./bin/dashboard-key.sh

Enter that key only in the local Task Center login page. It is separate from the worker token. Do not put either key in chat, logs, a public URL, or a webhook.

## Workers and real activity

The manager is a scheduler and viewer, not an AI model or worker runtime. A compatible worker must register with the local companion and claim tasks. Browser tasks require genuinely separate browser sessions supplied by the worker. Phone-screen tasks reserve the one physical screen exclusively. The Monitoring Wall shows images only when a worker submits real frames; no sample or fabricated camera feed is generated.

Companion source is included in companion/task-center. Its README documents the worker API, resource limits, setup, and test commands. Runtime data, owner keys, worker tokens, logs, and PID files are excluded from version control.
