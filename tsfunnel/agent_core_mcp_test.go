package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

type agentCoreRoundTripFunc func(*http.Request) (*http.Response, error)

func (f agentCoreRoundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func agentCoreToolJSON(t *testing.T, app *App, name string, args map[string]any) map[string]any {
	t.Helper()
	callCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	response := app.handleAgentCoreTool(callCtx, 1, name, args)
	result, ok := response["result"].(map[string]any)
	if !ok {
		t.Fatalf("%s returned no MCP result: %v", name, response)
	}
	if result["isError"] == true {
		t.Fatalf("%s returned MCP error: %v", name, result)
	}
	content, ok := result["content"].([]map[string]any)
	if !ok || len(content) == 0 {
		t.Fatalf("%s returned no text content: %v", name, result)
	}
	text, ok := content[0]["text"].(string)
	if !ok || text == "" {
		t.Fatalf("%s returned empty text content: %v", name, result)
	}
	var decoded map[string]any
	if err := json.Unmarshal([]byte(text), &decoded); err != nil {
		t.Fatalf("%s returned invalid JSON: %v; content=%s", name, err, text)
	}
	if decoded["ok"] != true {
		t.Fatalf("%s response is not successful: %v", name, decoded)
	}
	return decoded
}

func TestAgentCoreMCPDirectBridgeLive(t *testing.T) {
	if strings.TrimSpace(os.Getenv("LOCAL_SECRET")) == "" {
		t.Skip("the per-launch local secret is only available to the supervised tsfunnel process")
	}
	client := &http.Client{Timeout: 500 * time.Millisecond}
	healthRequest, _ := http.NewRequest(http.MethodGet, agentCoreMCPBase+"/health", nil)
	healthRequest.Header.Set("X-DroidPod-Local-Secret", os.Getenv("LOCAL_SECRET"))
	response, err := client.Do(healthRequest)
	if err != nil {
		t.Skipf("Agent Core local service is not running in this test environment: %v", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("Agent Core health status = %d", response.StatusCode)
	}

	app := &App{}
	status := agentCoreToolJSON(t, app, "agent_core_status", map[string]any{})
	if status["version"] != "0.3.3-android" || status["mode"] != "android-native-no-llm" || status["agents"] != float64(6) || status["screenOwnership"] != "disabled" || status["screenActionsAllowed"] != true || status["screenActionsRequireApproval"] != true {
		t.Fatalf("unexpected Agent Core status: %v", status)
	}

	monitor := agentCoreToolJSON(t, app, "agent_monitor_latest", map[string]any{})
	if monitor["screenOwnership"] != "disabled" {
		t.Fatalf("monitor must never own the screen: %v", monitor)
	}
	events := agentCoreToolJSON(t, app, "agent_monitor_events", map[string]any{"limit": float64(20)})
	if _, ok := events["events"].([]any); !ok {
		t.Fatalf("monitor events endpoint returned an invalid result: %v", events)
	}

	checkImage := func(tool string, response map[string]any) {
		t.Helper()
		result, ok := response["result"].(map[string]any)
		if !ok {
			t.Fatalf("%s returned no MCP result: %v", tool, response)
		}
		content, ok := result["content"].([]map[string]any)
		if !ok || len(content) < 2 {
			t.Fatalf("%s returned no image content: %v", tool, result)
		}
		image, ok := content[0]["data"].(string)
		if !ok || content[0]["type"] != "image" {
			t.Fatalf("%s did not return an MCP image: %v", tool, content[0])
		}
		decoded, err := base64.StdEncoding.DecodeString(image)
		if err != nil || len(decoded) < 4 || decoded[0] != 0xff || decoded[1] != 0xd8 || decoded[2] != 0xff {
			t.Fatalf("%s did not return a valid JPEG: len=%d err=%v", tool, len(decoded), err)
		}
		note, _ := content[1]["text"].(string)
		if !strings.Contains(note, "بلا استحواذ") {
			t.Fatalf("%s image note did not confirm read-only mode: %q", tool, note)
		}
	}
	if monitor["hasFrame"] == true {
		checkImage("agent_monitor_frame", app.handleAgentCoreTool(context.Background(), 20, "agent_monitor_frame", map[string]any{}))
		checkImage("agent_monitor_capture", app.handleAgentCoreTool(context.Background(), 21, "agent_monitor_capture", map[string]any{}))
	} else {
		observation, _ := monitor["observation"].(map[string]any)
		if observation["privateAppExcluded"] != true {
			t.Fatalf("no monitor frame is available and the current app is not marked private: %v", monitor)
		}
		for _, tool := range []string{"agent_monitor_frame", "agent_monitor_capture"} {
			response := app.handleAgentCoreTool(context.Background(), 22, tool, map[string]any{})
			result, _ := response["result"].(map[string]any)
			if result["isError"] != true {
				t.Fatalf("%s must refuse to return private-app pixels: %v", tool, response)
			}
		}
	}

	agents := agentCoreToolJSON(t, app, "agent_list", map[string]any{})
	roles, ok := agents["agents"].([]any)
	if !ok || len(roles) != 6 {
		t.Fatalf("expected six Agent Core roles, got: %v", agents)
	}

	tasks := agentCoreToolJSON(t, app, "agent_tasks", map[string]any{"limit": float64(5)})
	recent, ok := tasks["tasks"].([]any)
	if !ok || len(recent) > 5 {
		t.Fatalf("unexpected task summary response: %v", tasks)
	}

	planned := agentCoreToolJSON(t, app, "agent_screen_plan", map[string]any{
		"goal": "اضغط زر الرقم ٢ في الآلة الحاسبة",
		"tree": map[string]any{
			"package": "com.miui.calculator",
			"nodes": []any{
				map[string]any{"node_id": float64(8069056), "text": "٢", "clickable": true, "enabled": true, "bounds": []any{float64(20), float64(30), float64(80), float64(90)}},
				map[string]any{"node_id": float64(8069057), "text": "١", "clickable": true, "enabled": true, "bounds": []any{float64(90), float64(30), float64(150), float64(90)}},
			},
		},
	})
	plan, ok := planned["plan"].(map[string]any)
	if !ok || plan["mode"] != "supervised_single_step" || plan["recommendation"] != "inspect" ||
		plan["candidateLabel"] != "٢" || plan["canExecute"] != false ||
		plan["screenActionsAllowed"] != false || plan["screenOwnershipRequested"] != false {
		t.Fatalf("planner returned an unsafe or unexpected suggestion: %v", planned)
	}
}

func TestAgentCoreEndpointAllowlist(t *testing.T) {
	for _, endpoint := range []string{"/v1/status", "/v1/agents", "/v1/tasks?limit=10",
		"/v1/tasks/123e4567-e89b-12d3-a456-426614174000/approve",
		"/v1/tasks/123e4567-e89b-12d3-a456-426614174000/cancel",
		"/v1/monitor/latest", "/v1/monitor/frame", "/v1/monitor/events?limit=20",
		"/v1/monitor/capture"} {
		if !allowedAgentCoreEndpoint(endpoint) {
			t.Errorf("safe endpoint rejected: %s", endpoint)
		}
	}
	for _, endpoint := range []string{"/take", "/v1/tasks?limit=1000", "/v1/tasks/../../approve",
		"/v1/tasks/not-a-uuid/cancel", "http://example.com/v1/status", "/admin", "/v1/commands/../shell"} {
		if allowedAgentCoreEndpoint(endpoint) {
			t.Errorf("unsafe endpoint accepted: %s", endpoint)
		}
	}
}

func TestAgentCoreTaskLifecycleThroughMCP(t *testing.T) {
	if os.Getenv("DROIDPOD_SUPERVISED") != "1" || strings.TrimSpace(os.Getenv("LOCAL_SECRET")) == "" {
		t.Skip("the per-launch local secret is only available to the supervised tsfunnel process")
	}
	client := &http.Client{Timeout: 500 * time.Millisecond}
	health, err := client.Get(agentCoreMCPBase + "/health")
	if err != nil {
		t.Skipf("Android-native Agent Core not running in this test environment: %v", err)
	}
	health.Body.Close()

	app := &App{}
	created := agentCoreToolJSON(t, app, "agent_command", map[string]any{
		"role":    "observer",
		"command": "اقرأ ملخص الشاشة الحالية",
	})
	task, ok := created["task"].(map[string]any)
	if !ok {
		t.Fatalf("agent_command returned no task: %v", created)
	}
	taskID, _ := task["id"].(string)
	if taskID == "" || task["status"] != "needs_approval" || task["approved"] != false {
		t.Fatalf("command must wait for approval by default: %v", task)
	}

	approved := agentCoreToolJSON(t, app, "agent_task_approve", map[string]any{"task_id": taskID})
	approvedTask, ok := approved["task"].(map[string]any)
	if !ok || approvedTask["status"] != "queued" || approvedTask["approved"] != true {
		t.Fatalf("approval did not release read-only task: %v", approved)
	}

	deadline := time.Now().Add(5 * time.Second)
	var completed map[string]any
	for time.Now().Before(deadline) {
		list := agentCoreToolJSON(t, app, "agent_tasks", map[string]any{"limit": float64(100)})
		items, _ := list["tasks"].([]any)
		for _, item := range items {
			entry, _ := item.(map[string]any)
			if entry["id"] == taskID {
				completed = entry
				break
			}
		}
		if completed != nil && (completed["status"] == "succeeded" || completed["status"] == "failed") {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if completed == nil || completed["status"] != "succeeded" {
		t.Fatalf("approved observation task did not complete: %v", completed)
	}
	result, _ := completed["result"].(map[string]any)
	if result["screenActionsExecuted"] != float64(0) || result["screenOwnershipRequested"] != false ||
		completed["screenActionsAllowed"] != false {
		t.Fatalf("task violated read-only screen policy: %v", completed)
	}

	cancelled := agentCoreToolJSON(t, app, "agent_task_create", map[string]any{
		"title": "اختبار الإلغاء", "role": "verifier", "kind": "check",
		"goal": "تحقق من ملخص المراقبة", "requiresApproval": true,
	})
	cancelTask, _ := cancelled["task"].(map[string]any)
	cancelID, _ := cancelTask["id"].(string)
	if cancelID == "" || cancelTask["status"] != "needs_approval" {
		t.Fatalf("second task did not await approval: %v", cancelled)
	}
	cancelResponse := agentCoreToolJSON(t, app, "agent_task_cancel", map[string]any{"task_id": cancelID})
	cancelledTask, _ := cancelResponse["task"].(map[string]any)
	if cancelledTask["status"] != "cancelled" {
		t.Fatalf("task cancel failed: %v", cancelResponse)
	}
}

func TestAgentTapTaskUsesPrivateLocalSessionAndExplicitApproval(t *testing.T) {
	t.Setenv("LOCAL_SECRET", "test-session-secret")
	oldClient := agentCoreMCPClient
	defer func() { agentCoreMCPClient = oldClient }()

	var capturedMethod, capturedPath, capturedHost, capturedSecret string
	var capturedBody map[string]any
	agentCoreMCPClient = &http.Client{Timeout: time.Second, Transport: agentCoreRoundTripFunc(
		func(req *http.Request) (*http.Response, error) {
			capturedMethod = req.Method
			capturedPath = req.URL.Path
			capturedHost = req.URL.Host
			capturedSecret = req.Header.Get("X-DroidPod-Local-Secret")
			body, _ := io.ReadAll(req.Body)
			_ = json.Unmarshal(body, &capturedBody)
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     make(http.Header),
				Body:       io.NopCloser(strings.NewReader("{\"ok\":true,\"task\":{\"id\":\"123e4567-e89b-12d3-a456-426614174000\",\"status\":\"needs_approval\",\"approved\":false}}")),
				Request:    req,
			}, nil
		},
	)}

	out := agentCoreToolJSON(t, &App{}, "agent_task_create", map[string]any{
		"title": "نقرة معتمدة", "role": "executor", "kind": "tap", "goal": "اضغط زر الرقم اثنين",
		"targetText": "٢", "expectedPackage": "com.miui.calculator", "requiresApproval": true,
	})
	if out["task"] == nil {
		t.Fatalf("no task was returned: %v", out)
	}
	if capturedMethod != http.MethodPost || capturedPath != "/v1/tasks" || capturedHost != "127.0.0.1:28789" {
		t.Fatalf("tap request escaped the fixed local task endpoint: method=%s host=%s path=%s", capturedMethod, capturedHost, capturedPath)
	}
	if capturedSecret != "test-session-secret" {
		t.Fatalf("private per-launch header missing or wrong: %q", capturedSecret)
	}
	if capturedBody["kind"] != "tap" || capturedBody["role"] != "executor" ||
		capturedBody["targetText"] != "٢" || capturedBody["expectedPackage"] != "com.miui.calculator" ||
		capturedBody["requiresApproval"] != true {
		t.Fatalf("tap payload was not bounded/approved as expected: %v", capturedBody)
	}
}

func TestAgentCoreLocalCallsFailClosedWithoutSessionSecret(t *testing.T) {
	t.Setenv("LOCAL_SECRET", "")
	oldClient := agentCoreMCPClient
	defer func() { agentCoreMCPClient = oldClient }()
	called := false
	agentCoreMCPClient = &http.Client{Transport: agentCoreRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		called = true
		return nil, nil
	})}
	_, err := agentCoreMCPCall(context.Background(), http.MethodGet, "/v1/status", nil)
	if err == nil || !strings.Contains(err.Error(), "authentication is unavailable") {
		t.Fatalf("missing session secret was not rejected: %v", err)
	}
	if called {
		t.Fatal("native Agent Core was contacted without a session secret")
	}
}

func TestAgentCoreMCPNetworkFailureIsSingleAttempt(t *testing.T) {
	t.Setenv("LOCAL_SECRET", "test-session-secret")
	oldClient := agentCoreMCPClient
	defer func() { agentCoreMCPClient = oldClient }()
	calls := 0
	agentCoreMCPClient = &http.Client{Timeout: time.Second, Transport: agentCoreRoundTripFunc(
		func(req *http.Request) (*http.Response, error) {
			calls++
			return nil, errors.New("simulated local API connection loss")
		},
	)}
	_, err := agentCoreMCPCall(context.Background(), http.MethodPost, "/v1/tasks", map[string]any{
		"title": "single action", "role": "executor", "kind": "tap", "goal": "one exact tap",
		"targetText": "٢", "expectedPackage": "com.miui.calculator", "requiresApproval": true,
	})
	if err == nil || !strings.Contains(err.Error(), "unavailable") {
		t.Fatalf("connection failure was not surfaced: %v", err)
	}
	if calls != 1 {
		t.Fatalf("network failure retried %d times; want exactly one attempt", calls)
	}
}
