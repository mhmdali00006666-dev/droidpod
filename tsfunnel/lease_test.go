package main

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"
)

func TestMCPNeverCreatesPersistentScreenOwnership(t *testing.T) {
	var mu sync.Mutex
	var seen []bridgeRequest
	app := newBridgeApp(t, func(req bridgeRequest) any {
		mu.Lock()
		seen = append(seen, req)
		mu.Unlock()
		if req.LeaseTTLMs != 0 {
			t.Errorf("%s carried a non-zero lease TTL: %d", req.Action, req.LeaseTTLMs)
		}
		switch req.Action {
		case "status":
			return map[string]any{"screen_on": true}
		case "get_tree":
			return map[string]any{"screen": map[string]any{"package": "com.example", "nodes": []any{}}}
		default:
			return map[string]any{"outcome": outcomeSent}
		}
	})

	clients := []rpcCaller{
		{ClientID: "client_a", ClientName: "ChatGPT"},
		{ClientID: "client_b", ClientName: "Observer"},
	}
	for _, caller := range clients {
		ctx := withCaller(context.Background(), caller)
		for _, item := range []struct {
			name string
			args map[string]any
		}{
			{"phone_get_tree", map[string]any{"format": "json"}},
			{"phone_click", map[string]any{"x": 40, "y": 50}},
		} {
			if body, failed := callTool(t, app, ctx, item.name, item.args); failed {
				t.Fatalf("%s for %s failed: %s", item.name, caller.ClientName, body)
			}
			if snap := app.lease.snapshot(caller.ClientID); snap != nil {
				t.Fatalf("%s created a persistent screen lease: %+v", item.name, snap)
			}
		}
		statusText, failed := callTool(t, app, ctx, "phone_status", nil)
		if failed {
			t.Fatalf("phone_status failed: %s", statusText)
		}
		status := decode(t, statusText)
		if status["screen_ownership"] != "disabled" {
			t.Fatalf("phone_status did not report screen_ownership=disabled: %s", statusText)
		}
		if _, ok := status["screen_lease"]; ok {
			t.Fatalf("phone_status exposed a screen owner: %s", statusText)
		}
	}

	mu.Lock()
	defer mu.Unlock()
	if len(seen) != len(clients)*3 {
		t.Fatalf("phone bridge received %d requests, want %d", len(seen), len(clients)*3)
	}
	if snap := app.lease.snapshot(""); snap != nil {
		t.Fatalf("an owner remains after all requests: %+v", snap)
	}
}

func TestPhoneReleaseIsNoOpWhenOwnershipIsDisabled(t *testing.T) {
	var phoneCalls int
	app := newBridgeApp(t, func(req bridgeRequest) any {
		phoneCalls++
		return map[string]any{"outcome": outcomeSent}
	})
	ctx := withCaller(context.Background(), rpcCaller{ClientID: "client_a", ClientName: "ChatGPT"})
	body, failed := callTool(t, app, ctx, "phone_release", nil)
	if failed {
		t.Fatalf("phone_release should safely report no owner: %s", body)
	}
	result := decode(t, body)
	if result["released"] != false || result["reason"] != "screen_ownership_disabled" {
		t.Fatalf("unexpected release result: %s", body)
	}
	if phoneCalls != 0 {
		t.Fatalf("release made %d phone calls; no screen owner exists", phoneCalls)
	}
	if snap := app.lease.snapshot("client_a"); snap != nil {
		t.Fatalf("release created/retained a screen owner: %+v", snap)
	}
}

func TestMCPToolsDoNotExposeTakeControl(t *testing.T) {
	app := newBridgeApp(t, func(req bridgeRequest) any { return map[string]any{} })
	ctx := withCaller(context.Background(), rpcCaller{ClientID: "client_a", ClientName: "ChatGPT"})
	response := app.handleRPC(ctx, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	result := response["result"].(map[string]any)
	tools := result["tools"].([]map[string]any)
	for _, tool := range tools {
		if tool["name"] == "phone_request_control" {
			t.Fatal("phone_request_control must not be exposed")
		}
	}
}

func TestScreenObservationIsAvailableToMultipleClients(t *testing.T) {
	app := newBridgeApp(t, func(req bridgeRequest) any {
		if req.Action != "get_tree" {
			t.Errorf("unexpected bridge action %s", req.Action)
		}
		return map[string]any{"screen": map[string]any{"package": "com.example", "nodes": []any{}}}
	})
	for _, id := range []string{"client_a", "client_b", "client_c"} {
		ctx := withCaller(context.Background(), rpcCaller{ClientID: id, ClientName: id})
		body, failed := callTool(t, app, ctx, "phone_get_tree", map[string]any{"format": "json"})
		if failed {
			t.Fatalf("read from %s blocked by another client: %s", id, body)
		}
		if snap := app.lease.snapshot(id); snap != nil {
			t.Fatalf("read from %s created a persistent owner: %+v", id, snap)
		}
	}
}

func TestLegacyLeaseAPIAndBusyMappingFailClosed(t *testing.T) {
	lease := newScreenLease(time.Now)
	for _, use := range []screenUse{screenRead, screenControl} {
		release, ttl, conflict := lease.acquire(
			rpcCaller{ClientID: "legacy-client", ClientName: "Legacy Client"},
			"phone_click", use,
		)
		if release != nil || ttl != 0 || conflict == nil || !conflict.Disabled {
			t.Fatalf("lease acquire must be permanently disabled: hasRelease=%t ttl=%v conflict=%+v", release != nil, ttl, conflict)
		}
		response := leaseBusyResult(1, true, conflict)
		content := response["result"].(map[string]any)["content"].([]map[string]any)
		var result map[string]any
		if err := json.Unmarshal([]byte(content[0]["text"].(string)), &result); err != nil {
			t.Fatal(err)
		}
		if result["error_code"] != "screen_ownership_disabled" || result["outcome"] != outcomeNotSent {
			t.Fatalf("legacy acquire mapped to an unexpected error: %v", result)
		}
		if snapshot := lease.snapshot("legacy-client"); snapshot != nil {
			t.Fatalf("legacy acquire created a screen owner: %+v", snapshot)
		}
	}
}
