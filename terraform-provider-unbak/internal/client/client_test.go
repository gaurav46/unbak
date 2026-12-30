package client

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestNullableStringMarshalJSON(t *testing.T) {
	connPatch := UpdateConnectionRequest{
		SecretID:          ClearString(),
		SSHTunnelSecretID: nil, // omitted
	}
	raw, err := json.Marshal(connPatch)
	if err != nil {
		t.Fatalf("marshal UpdateConnectionRequest: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	val, exists := m["secret_id"]
	if !exists || val != nil {
		t.Fatalf("expected secret_id to be explicit JSON null, got raw=%s", string(raw))
	}
	if _, exists := m["ssh_tunnel_secret_id"]; exists {
		t.Fatalf("expected ssh_tunnel_secret_id to be omitted, got raw=%s", string(raw))
	}

	sinkPatch := UpdateSinkRequest{
		ObjectStoreURL:    ClearString(),
		SecretID:          SetString("sec-123"),
		SSHTunnelSecretID: ClearString(),
	}
	rawSink, err := json.Marshal(sinkPatch)
	if err != nil {
		t.Fatalf("marshal UpdateSinkRequest: %v", err)
	}
	var sm map[string]any
	if err := json.Unmarshal(rawSink, &sm); err != nil {
		t.Fatalf("unmarshal sink: %v", err)
	}
	if v, ok := sm["object_store_url"]; !ok || v != nil {
		t.Fatalf("expected object_store_url null, got %s", string(rawSink))
	}
	if sm["secret_id"] != "sec-123" {
		t.Fatalf("expected secret_id=sec-123, got %s", string(rawSink))
	}
	if v, ok := sm["ssh_tunnel_secret_id"]; !ok || v != nil {
		t.Fatalf("expected ssh_tunnel_secret_id null, got %s", string(rawSink))
	}

	pipePatch := UpdatePipelineRequest{
		ScheduleCron:     ClearString(),
		ScheduleTimezone: ClearString(),
	}
	rawPipe, err := json.Marshal(pipePatch)
	if err != nil {
		t.Fatalf("marshal UpdatePipelineRequest: %v", err)
	}
	var pm map[string]any
	if err := json.Unmarshal(rawPipe, &pm); err != nil {
		t.Fatalf("unmarshal pipe: %v", err)
	}
	if v, ok := pm["schedule_cron"]; !ok || v != nil {
		t.Fatalf("expected schedule_cron null, got %s", string(rawPipe))
	}
	if v, ok := pm["schedule_timezone"]; !ok || v != nil {
		t.Fatalf("expected schedule_timezone null, got %s", string(rawPipe))
	}

	secretPatch := UpdateSecretRequest{
		ExternalRef: ClearString(),
		Reason:      "clear",
	}
	rawSec, err := json.Marshal(secretPatch)
	if err != nil {
		t.Fatalf("marshal UpdateSecretRequest: %v", err)
	}
	var secMap map[string]any
	if err := json.Unmarshal(rawSec, &secMap); err != nil {
		t.Fatalf("unmarshal secret: %v", err)
	}
	if v, ok := secMap["external_ref"]; !ok || v != nil {
		t.Fatalf("expected external_ref null, got %s", string(rawSec))
	}

	chPatch := UpdateNotificationChannelRequest{
		SecretID: ClearString(),
	}
	rawCh, err := json.Marshal(chPatch)
	if err != nil {
		t.Fatalf("marshal UpdateNotificationChannelRequest: %v", err)
	}
	var chMap map[string]any
	if err := json.Unmarshal(rawCh, &chMap); err != nil {
		t.Fatalf("unmarshal channel: %v", err)
	}
	if v, ok := chMap["secret_id"]; !ok || v != nil {
		t.Fatalf("expected secret_id null, got %s", string(rawCh))
	}
}

func TestPlainHTTPEndpointPolicy(t *testing.T) {
	// Loopback http:// endpoints are allowed without opt-in.
	for _, ep := range []string{"http://127.0.0.1:8080", "http://localhost:8080", "http://[::1]:8080"} {
		if _, err := New(ep, "tok", false); err != nil {
			t.Fatalf("expected loopback endpoint %q to be allowed, got error: %v", ep, err)
		}
		if IsNonLoopbackHTTP(ep) {
			t.Fatalf("IsNonLoopbackHTTP(%q) = true, want false", ep)
		}
	}

	// Non-loopback http:// is rejected by default.
	remoteHTTP := "http://unbak.internal:8080"
	if !IsNonLoopbackHTTP(remoteHTTP) {
		t.Fatalf("IsNonLoopbackHTTP(%q) = false, want true", remoteHTTP)
	}
	if _, err := New(remoteHTTP, "tok", false); err == nil {
		t.Fatalf("expected non-loopback plain http:// to be rejected by default")
	}

	// Non-loopback http:// is allowed when explicitly opted in.
	if _, err := NewWithOptions(remoteHTTP, "tok", Options{AllowInsecureHTTP: true}); err != nil {
		t.Fatalf("expected non-loopback http:// to succeed with AllowInsecureHTTP=true, got: %v", err)
	}
}

func TestCheckRedirectRejectsRedirects(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://evil.example.com/steal", http.StatusTemporaryRedirect)
	}))
	defer srv.Close()

	c, err := New(srv.URL, "unbak_pqt_secret_token", false)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	_, err = c.GetConnection(context.Background(), "conn-1")
	if err == nil {
		t.Fatalf("expected redirect to be rejected")
	}
	if !strings.Contains(err.Error(), "redirects are not permitted") {
		t.Fatalf("expected redirect error message, got: %v", err)
	}
}

func TestSanitizeErrorSnippet(t *testing.T) {
	raw := []byte("\x1b[31mGateway\r\nError\t" + strings.Repeat("é", 250))
	snippet := sanitizeErrorSnippet(raw, 200)
	if !utf8.ValidString(snippet) {
		t.Fatalf("snippet is not valid UTF-8: %q", snippet)
	}
	if strings.ContainsAny(snippet, "\x1b\r\n\t") {
		t.Fatalf("snippet still contains control chars: %q", snippet)
	}
	if !strings.HasSuffix(snippet, "...") {
		t.Fatalf("expected truncated snippet to end with ..., got %q", snippet)
	}
	if utf8.RuneCountInString(snippet) > 203 {
		t.Fatalf("expected <= 203 runes, got %d", utf8.RuneCountInString(snippet))
	}
}
