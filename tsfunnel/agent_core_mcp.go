package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const agentCoreMCPBase = "http://127.0.0.1:28789"

var agentCoreMCPClient = &http.Client{
	Timeout: 1800 * time.Millisecond,
	Transport: &http.Transport{
		Proxy:               nil,
		DialContext:         (&net.Dialer{Timeout: 350 * time.Millisecond, KeepAlive: 15 * time.Second}).DialContext,
		MaxIdleConns:        4,
		MaxIdleConnsPerHost: 4,
		IdleConnTimeout:     30 * time.Second,
	},
}
var agentCoreCaptureClient = &http.Client{
	Timeout:   12 * time.Second,
	Transport: agentCoreMCPClient.Transport,
}

type agentCoreHTTPError struct {
	Status  int
	Code    string
	Message string
}

func (e *agentCoreHTTPError) Error() string {
	if e == nil {
		return "Agent Core rejected the request"
	}
	return e.Message
}

func (e *agentCoreHTTPError) Outcome() string {
	if e == nil || e.Status >= 500 {
		return outcomeUnknown
	}
	return outcomeNotSent
}

// agentCoreMCPCall is deliberately limited to the loopback Agent Core API.
// No caller-supplied URL, shell command, or arbitrary path can reach it.
func validAgentTaskID(id string) bool {
	if len(id) != 36 {
		return false
	}
	for i, r := range id {
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if r != '-' {
				return false
			}
			continue
		}
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f')) {
			return false
		}
	}
	return true
}

func allowedAgentCoreEndpoint(endpoint string) bool {
	switch endpoint {
	case "/health", "/v1/status", "/v1/agents", "/v1/tasks", "/v1/monitor/latest",
		"/v1/screen-plan", "/v1/commands", "/v1/monitor/capture",
		"/v1/monitor/frame", "/v1/monitor/events":
		return true
	}
	if strings.HasPrefix(endpoint, "/v1/tasks?limit=") {
		limit, err := strconv.Atoi(strings.TrimPrefix(endpoint, "/v1/tasks?limit="))
		return err == nil && limit >= 1 && limit <= 100
	}
	if strings.HasPrefix(endpoint, "/v1/monitor/events?limit=") {
		limit, err := strconv.Atoi(strings.TrimPrefix(endpoint, "/v1/monitor/events?limit="))
		return err == nil && limit >= 1 && limit <= 100
	}
	for _, suffix := range []string{"/approve", "/cancel"} {
		if strings.HasPrefix(endpoint, "/v1/tasks/") && strings.HasSuffix(endpoint, suffix) {
			id := strings.TrimSuffix(strings.TrimPrefix(endpoint, "/v1/tasks/"), suffix)
			return validAgentTaskID(id)
		}
	}
	return false
}

// The native Agent Core API is loopback-only inside DroidPod Parallel.
// The HTTP endpoints are allowlisted and never accept caller-supplied URLs.
func agentCoreMCPCall(ctx context.Context, method, endpoint string, payload any) ([]byte, error) {
	if !allowedAgentCoreEndpoint(endpoint) {
		return nil, fmt.Errorf("unsupported Agent Core endpoint")
	}
	var body io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			return nil, fmt.Errorf("invalid request data")
		}
		if len(raw) > 256*1024 {
			return nil, fmt.Errorf("request exceeds 256 KiB")
		}
		body = bytes.NewReader(raw)
	}
	localSecret := os.Getenv("LOCAL_SECRET")
	if strings.TrimSpace(localSecret) == "" {
		return nil, fmt.Errorf("local Agent Core authentication is unavailable")
	}
	req, err := http.NewRequestWithContext(ctx, method, agentCoreMCPBase+endpoint, body)
	if err != nil {
		return nil, fmt.Errorf("could not create local Agent Core request")
	}
	req.Header.Set("X-DroidPod-Local-Secret", localSecret)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := agentCoreMCPClient
	if endpoint == "/v1/monitor/capture" {
		client = agentCoreCaptureClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("Android-native Agent Core unavailable: %s", err.Error())
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024+1))
	if err != nil {
		return nil, fmt.Errorf("could not read Agent Core response")
	}
	if len(raw) > 2*1024*1024 {
		return nil, fmt.Errorf("Agent Core response exceeds 2 MiB")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var info struct {
			Error string `json:"error"`
			Code  string `json:"error_code"`
		}
		_ = json.Unmarshal(raw, &info)
		if info.Error == "" {
			info.Error = http.StatusText(resp.StatusCode)
		}
		code := info.Code
		if code == "" {
			matched, _ := regexp.MatchString("^[a-z][a-z0-9_]{2,80}$", strings.TrimSpace(info.Error))
			if matched {
				code = strings.TrimSpace(info.Error)
			}
		}
		return nil, &agentCoreHTTPError{Status: resp.StatusCode, Code: code, Message: strings.TrimSpace(info.Error)}
	}
	return raw, nil
}

func (a *App) handleAgentCoreTool(ctx context.Context, id any, name string, args map[string]any) map[string]any {
	method, endpoint := http.MethodGet, ""
	var payload any
	switch name {
	case "agent_core_status":
		endpoint = "/v1/status"
	case "agent_list":
		endpoint = "/v1/agents"
	case "agent_tasks":
		limit := 30
		if raw, ok := args["limit"]; ok {
			switch n := raw.(type) {
			case float64:
				if n != float64(int(n)) || n < 1 || n > 100 {
					return errorResult(id, false, &phoneError{outcomeNotSent, "invalid_args", "limit must be an integer from 1 to 100"})
				}
				limit = int(n)
			case int:
				if n < 1 || n > 100 {
					return errorResult(id, false, &phoneError{outcomeNotSent, "invalid_args", "limit must be from 1 to 100"})
				}
				limit = n
			default:
				return errorResult(id, false, &phoneError{outcomeNotSent, "invalid_args", "limit must be an integer"})
			}
		}
		endpoint = fmt.Sprintf("/v1/tasks?limit=%d", limit)
	case "agent_monitor_latest":
		endpoint = "/v1/monitor/latest"
	case "agent_monitor_frame":
		endpoint = "/v1/monitor/frame"
	case "agent_monitor_events":
		limit := 30
		if raw, ok := args["limit"]; ok {
			n, valid := asFloat64(raw)
			if !valid || n != math.Trunc(n) || n < 1 || n > 100 {
				return errorResult(id, false, &phoneError{outcomeNotSent, "invalid_args", "limit must be an integer from 1 to 100"})
			}
			limit = int(n)
		}
		endpoint = fmt.Sprintf("/v1/monitor/events?limit=%d", limit)
	case "agent_monitor_capture":
		method, endpoint = http.MethodPost, "/v1/monitor/capture"
		payload = map[string]any{}
	case "agent_screen_plan":
		method, endpoint = http.MethodPost, "/v1/screen-plan"
		payload = map[string]any{"goal": args["goal"], "tree": args["tree"]}
	case "agent_task_create":
		method, endpoint = http.MethodPost, "/v1/tasks"
		payload = map[string]any{"title": args["title"], "role": args["role"], "kind": args["kind"],
			"goal": args["goal"], "requiresApproval": args["requiresApproval"],
			"targetText": args["targetText"], "expectedPackage": args["expectedPackage"]}
	case "agent_command":
		method, endpoint = http.MethodPost, "/v1/commands"
		payload = map[string]any{"role": args["role"], "command": args["command"]}
		if value, exists := args["title"]; exists {
			payload.(map[string]any)["title"] = value
		}
		if value, exists := args["kind"]; exists {
			payload.(map[string]any)["kind"] = value
		}
		if value, exists := args["targetText"]; exists {
			payload.(map[string]any)["targetText"] = value
		}
		if value, exists := args["expectedPackage"]; exists {
			payload.(map[string]any)["expectedPackage"] = value
		}
		// Omit the field when unspecified so Android's default (approval=true
		// for commands) is applied instead of JSON null coercing to false.
		if value, exists := args["requiresApproval"]; exists {
			payload.(map[string]any)["requiresApproval"] = value
		}
	case "agent_task_approve":
		method, endpoint = http.MethodPost, "/v1/tasks/"+args["task_id"].(string)+"/approve"
		payload = map[string]any{}
	case "agent_task_cancel":
		method, endpoint = http.MethodPost, "/v1/tasks/"+args["task_id"].(string)+"/cancel"
		payload = map[string]any{}
	default:
		return errorResult(id, false, &phoneError{outcomeNotSent, "unknown_agent_tool", "Unknown Agent Core tool"})
	}
	raw, err := agentCoreMCPCall(ctx, method, endpoint, payload)
	if err != nil {
		var apiErr *agentCoreHTTPError
		if errors.As(err, &apiErr) {
			code := apiErr.Code
			if code == "" {
				code = "agent_core_rejected"
			}
			return errorResult(id, false, &phoneError{apiErr.Outcome(), code, apiErr.Error()})
		}
		return errorResult(id, false, &phoneError{outcomeUnknown, "agent_core_unavailable", err.Error()})
	}
	if name == "agent_monitor_frame" || name == "agent_monitor_capture" {
		var frame struct {
			Data       string `json:"data"`
			MIME       string `json:"mimeType"`
			Width      int    `json:"width"`
			Height     int    `json:"height"`
			CapturedAt string `json:"capturedAt"`
		}
		if json.Unmarshal(raw, &frame) != nil || frame.Data == "" {
			return errorResult(id, false, &phoneError{outcomeUnknown, "frame_unavailable", "Native monitor returned no image"})
		}
		img := map[string]any{"type": "image", "data": frame.Data, "mimeType": frame.MIME}
		kind := "إطار المراقبة المخزّن"
		if name == "agent_monitor_capture" {
			kind = "لقطة مراقبة حديثة"
		}
		note := fmt.Sprintf("%s: %dx%d · %s · قراءة فقط بلا استحواذ على الشاشة.",
			kind, frame.Width, frame.Height, frame.CapturedAt)
		return imageResult(id, img, note)
	}
	return textResult(id, string(raw), false)
}
