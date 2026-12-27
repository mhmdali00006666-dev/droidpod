package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTakeViewShellIsDisabled(t *testing.T) {
	app, _, _ := newTestApp(t)
	for _, route := range []string{"/take", "/take/", "/take/assets/take.js", "/take/assets/take.css"} {
		rec := httptest.NewRecorder()
		app.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, route, nil))
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "screen_ownership_disabled") {
			t.Errorf("%s: got %d %s; want permanently disabled", route, rec.Code, rec.Body.String())
		}
		if app.take.blocked() {
			t.Error("rejected route changed screen ownership state")
		}
	}
}

func TestTakeControlRoutesStayDisabledForEveryMethod(t *testing.T) {
	app, _, _ := newTestApp(t)
	for _, method := range []string{http.MethodGet, http.MethodPost, http.MethodPut, http.MethodDelete, http.MethodHead} {
		for _, route := range []string{"/take", "/take/auth/login-begin", "/take/api/claim", "/take/api/input"} {
			rec := httptest.NewRecorder()
			app.ServeHTTP(rec, httptest.NewRequest(method, route, nil))
			if rec.Code != http.StatusForbidden {
				t.Errorf("%s %s: got %d, want 403", method, route, rec.Code)
			}
		}
	}
}
