package main

import (
	"context"
	"strings"
	"time"
)

const maxOwnerNameRunes = 64

// screenUse remains as a source-compatibility type for old call sites.
// It no longer grants ownership or reserves the display.
type screenUse int

const (
	screenNone screenUse = iota
	screenRead
	screenControl
)

// rpcCaller identifies the OAuth client making an MCP request.
type rpcCaller struct {
	ClientID   string
	ClientName string
	Scope      string
	TokenHash  string
	AuthGen    uint64
}

func (c rpcCaller) displayName() string {
	name := strings.TrimSpace(c.ClientName)
	if name == "" {
		name = c.ClientID
	}
	runes := []rune(name)
	if len(runes) > maxOwnerNameRunes {
		return string(runes[:maxOwnerNameRunes]) + "…"
	}
	return name
}

type callerContextKey struct{}

func withCaller(ctx context.Context, c rpcCaller) context.Context {
	return context.WithValue(ctx, callerContextKey{}, c)
}

func callerFromContext(ctx context.Context) (rpcCaller, bool) {
	c, ok := ctx.Value(callerContextKey{}).(rpcCaller)
	return c, ok && c.ClientID != ""
}

// leaseConflict is retained for compatibility with legacy error handling.
// Disabled is the only conflict the retired lease API may return.
type leaseConflict struct {
	OwnerID      string
	OwnerName    string
	InFlight     bool
	ActiveTool   string
	RetryAfterMs int64
	Disabled     bool
}

// leaseSnapshot remains only as a compatibility return type. It is never populated.
type leaseSnapshot struct {
	Owner       string `json:"owner"`
	Mine        *bool  `json:"mine,omitempty"`
	InFlight    bool   `json:"in_flight"`
	ActiveTool  string `json:"active_tool,omitempty"`
	ExpiresInMs *int64 `json:"expires_in_ms,omitempty"`
}

func (s *leaseSnapshot) toMap() map[string]any {
	if s == nil {
		return nil
	}
	return map[string]any{
		"owner": s.Owner, "in_flight": s.InFlight,
	}
}

// screenLease is a permanently disabled compatibility stub. It stores no
// owner, no expiry and no in-flight reservation. Every phone tool is an
// individual request; Android serializes individual inputs internally.
type screenLease struct{}

func newScreenLease(_ func() time.Time) *screenLease {
	return &screenLease{}
}

// acquire is fail-closed: a screen read or control action can never create a lease.
func (l *screenLease) acquire(caller rpcCaller, tool string, use screenUse) (func(), time.Duration, *leaseConflict) {
	if use == screenNone || caller.ClientID == "" {
		return func() {}, 0, nil
	}
	return nil, 0, &leaseConflict{Disabled: true}
}

// beginRelease is a compatibility no-op because there is no owner to release.
func (l *screenLease) beginRelease(clientID, tool string) (func(agreed bool) bool, string) {
	return nil, "screen_ownership_disabled"
}

func (l *screenLease) clear()                                  {}
func (l *screenLease) clearOwner(clientID string)              {}
func (l *screenLease) snapshot(viewerID string) *leaseSnapshot { return nil }

func formatConflictMessage(c *leaseConflict) string {
	if c == nil || c.Disabled {
		return "Persistent screen ownership is disabled."
	}
	return "Persistent screen ownership is disabled."
}
