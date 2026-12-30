package client

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// TestOpenAPIContract verifies that every path and HTTP method used by
// terraform-provider-unbak exists in docs/api/openapi.json.
func TestOpenAPIContract(t *testing.T) {
	specPath := filepath.Join("..", "..", "..", "docs", "api", "openapi.json")
	raw, err := os.ReadFile(specPath)
	if err != nil {
		t.Fatalf("failed to read OpenAPI spec at %s: %v", specPath, err)
	}

	var doc struct {
		OpenAPI string                            `json:"openapi"`
		Paths   map[string]map[string]interface{} `json:"paths"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("failed to parse OpenAPI JSON: %v", err)
	}
	if doc.OpenAPI != "3.1.0" {
		t.Fatalf("expected OpenAPI 3.1.0, got %q", doc.OpenAPI)
	}

	required := map[string][]string{
		"/api/connections":                       {"get", "post"},
		"/api/connections/{id}":                  {"get", "patch", "delete"},
		"/api/sinks":                             {"get", "post"},
		"/api/sinks/{id}":                        {"get", "patch", "delete"},
		"/api/policies":                          {"get", "post"},
		"/api/policies/{id}":                     {"get", "patch"},
		"/api/policies/{id}/archive":             {"post"},
		"/api/policies/{id}/versions":            {"get", "post"},
		"/api/policies/{id}/versions/{v}/submit": {"post"},
		"/api/pipelines":                         {"get", "post"},
		"/api/pipelines/{id}":                    {"get", "patch", "delete"},
		"/api/keys":                              {"get", "post"},
		"/api/keys/{id}":                         {"get", "patch", "delete"},
		"/api/notifications/channels":            {"get", "post"},
		"/api/notifications/channels/{id}":       {"get", "patch", "delete"},
	}

	for path, methods := range required {
		ops, ok := doc.Paths[path]
		if !ok {
			t.Errorf("OpenAPI spec missing required path %q", path)
			continue
		}
		for _, m := range methods {
			if _, ok := ops[m]; !ok {
				t.Errorf("OpenAPI spec path %q missing required method %q", path, m)
			}
		}
	}
}
