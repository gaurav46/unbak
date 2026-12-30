// Package client implements a typed HTTP client for unbak-server aligned with docs/api/openapi.json.
package client

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// ErrNotFound is returned when the control plane responds with HTTP 404.
var ErrNotFound = errors.New("resource not found")

// APIError represents a structured HTTP error envelope from unbak-server.
type APIError struct {
	StatusCode int
	Code       string
	Message    string
	Method     string
	Path       string
}

func (e *APIError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("%s %s failed with HTTP %d [%s]: %s", e.Method, e.Path, e.StatusCode, e.Code, e.Message)
	}
	return fmt.Sprintf("%s %s failed with HTTP %d: %s", e.Method, e.Path, e.StatusCode, e.Message)
}

// Client communicates with a live unbak-server control plane using Bearer authentication.
type Client struct {
	baseURL string
	token   string
	http    *http.Client
}

// New creates a new unbak-server API client.
func New(endpoint, token string, insecureSkipVerify bool) (*Client, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(endpoint), "/")
	parsed, err := url.Parse(trimmed)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, fmt.Errorf("invalid unbak endpoint %q: expected http:// or https:// URL", endpoint)
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, fmt.Errorf("invalid unbak endpoint %q: query strings and fragments are not allowed", endpoint)
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if insecureSkipVerify {
		transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} //nolint:gosec // opt-in for local dev self-signed TLS
	}
	return &Client{
		baseURL: trimmed,
		token:   strings.TrimSpace(token),
		http: &http.Client{
			Timeout:   30 * time.Second,
			Transport: transport,
		},
	}, nil
}

type apiErrorEnvelope struct {
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func (c *Client) doJSON(ctx context.Context, method, path string, reqBody any, respBody any) error {
	var bodyReader io.Reader
	if reqBody != nil {
		raw, err := json.Marshal(reqBody)
		if err != nil {
			return fmt.Errorf("marshal request for %s %s: %w", method, path, err)
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, bodyReader)
	if err != nil {
		return fmt.Errorf("build request for %s %s: %w", method, path, err)
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "terraform-provider-unbak")
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("HTTP %s %s failed: %w", method, path, err)
	}
	defer resp.Body.Close()

	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, 8*1024*1024))
	if err != nil {
		return fmt.Errorf("read response for %s %s: %w", method, path, err)
	}
	if resp.StatusCode == http.StatusNotFound {
		return ErrNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		apiErr := &APIError{
			StatusCode: resp.StatusCode,
			Method:     method,
			Path:       path,
		}
		var env apiErrorEnvelope
		if json.Unmarshal(rawResp, &env) == nil && env.Error.Message != "" {
			apiErr.Code = env.Error.Code
			apiErr.Message = env.Error.Message
		} else {
			snippet := strings.TrimSpace(string(rawResp))
			if len(snippet) > 200 {
				snippet = snippet[:200]
			}
			apiErr.Message = snippet
		}
		return apiErr
	}
	if respBody != nil && len(rawResp) > 0 {
		if err := json.Unmarshal(rawResp, respBody); err != nil {
			return fmt.Errorf("decode response for %s %s: %w", method, path, err)
		}
	}
	return nil
}

// ---------------- Connections ----------------

type Connection struct {
	ID                string          `json:"id"`
	Name              string          `json:"name"`
	Kind              string          `json:"kind"`
	Config            json.RawMessage `json:"config"`
	SecretID          *string         `json:"secret_id,omitempty"`
	SSHTunnelSecretID *string         `json:"ssh_tunnel_secret_id,omitempty"`
	CreatedAt         string          `json:"created_at"`
}

type CreateConnectionRequest struct {
	Name              string          `json:"name"`
	Kind              string          `json:"kind"`
	Config            json.RawMessage `json:"config"`
	SecretID          *string         `json:"secret_id,omitempty"`
	SSHTunnelSecretID *string         `json:"ssh_tunnel_secret_id,omitempty"`
}

type UpdateConnectionRequest struct {
	Name              *string          `json:"name,omitempty"`
	Kind              *string          `json:"kind,omitempty"`
	Config            *json.RawMessage `json:"config,omitempty"`
	SecretID          *string          `json:"secret_id,omitempty"`
	SSHTunnelSecretID *string          `json:"ssh_tunnel_secret_id,omitempty"`
}

func (c *Client) GetConnection(ctx context.Context, id string) (*Connection, error) {
	var out Connection
	if err := c.doJSON(ctx, http.MethodGet, "/api/connections/"+url.PathEscape(id), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) CreateConnection(ctx context.Context, req CreateConnectionRequest) (*Connection, error) {
	var out Connection
	if err := c.doJSON(ctx, http.MethodPost, "/api/connections", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) UpdateConnection(ctx context.Context, id string, req UpdateConnectionRequest) (*Connection, error) {
	var out Connection
	if err := c.doJSON(ctx, http.MethodPatch, "/api/connections/"+url.PathEscape(id), req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) DeleteConnection(ctx context.Context, id string) error {
	return c.doJSON(ctx, http.MethodDelete, "/api/connections/"+url.PathEscape(id), nil, nil)
}

// ---------------- Sinks ----------------

type Sink struct {
	ID                string          `json:"id"`
	Name              string          `json:"name"`
	Kind              string          `json:"kind"`
	ObjectStoreURL    *string         `json:"object_store_url,omitempty"`
	Config            json.RawMessage `json:"config"`
	SecretID          *string         `json:"secret_id,omitempty"`
	SSHTunnelSecretID *string         `json:"ssh_tunnel_secret_id,omitempty"`
	CreatedAt         string          `json:"created_at"`
}

type CreateSinkRequest struct {
	Name              string          `json:"name"`
	Kind              string          `json:"kind"`
	ObjectStoreURL    *string         `json:"object_store_url,omitempty"`
	Config            json.RawMessage `json:"config"`
	SecretID          *string         `json:"secret_id,omitempty"`
	SSHTunnelSecretID *string         `json:"ssh_tunnel_secret_id,omitempty"`
}

type UpdateSinkRequest struct {
	Name              *string          `json:"name,omitempty"`
	Kind              *string          `json:"kind,omitempty"`
	ObjectStoreURL    *string          `json:"object_store_url,omitempty"`
	Config            *json.RawMessage `json:"config,omitempty"`
	SecretID          *string          `json:"secret_id,omitempty"`
	SSHTunnelSecretID *string          `json:"ssh_tunnel_secret_id,omitempty"`
}

func (c *Client) GetSink(ctx context.Context, id string) (*Sink, error) {
	var out Sink
	if err := c.doJSON(ctx, http.MethodGet, "/api/sinks/"+url.PathEscape(id), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) CreateSink(ctx context.Context, req CreateSinkRequest) (*Sink, error) {
	var out Sink
	if err := c.doJSON(ctx, http.MethodPost, "/api/sinks", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) UpdateSink(ctx context.Context, id string, req UpdateSinkRequest) (*Sink, error) {
	var out Sink
	if err := c.doJSON(ctx, http.MethodPatch, "/api/sinks/"+url.PathEscape(id), req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) DeleteSink(ctx context.Context, id string) error {
	return c.doJSON(ctx, http.MethodDelete, "/api/sinks/"+url.PathEscape(id), nil, nil)
}

// ---------------- Policies & Policy Versions ----------------

type Policy struct {
	ID                    string  `json:"id"`
	Name                  string  `json:"name"`
	Description           string  `json:"description"`
	ConnectionID          string  `json:"connection_id"`
	SinkID                string  `json:"sink_id"`
	Environment           string  `json:"environment"`
	TargetMode            string  `json:"target_mode"`
	LatestVersion         int64   `json:"latest_version"`
	LatestVersionState    *string `json:"latest_version_state,omitempty"`
	LatestApprovedVersion *int64  `json:"latest_approved_version,omitempty"`
	ArchivedAt            *string `json:"archived_at,omitempty"`
	CreatedAt             string  `json:"created_at"`
}

type CreatePolicyRequest struct {
	Name         string `json:"name"`
	Description  string `json:"description"`
	ConnectionID string `json:"connection_id"`
	SinkID       string `json:"sink_id"`
	Environment  string `json:"environment"`
	TargetMode   string `json:"target_mode"`
}

type UpdatePolicyRequest struct {
	Name         *string `json:"name,omitempty"`
	Description  *string `json:"description,omitempty"`
	ConnectionID *string `json:"connection_id,omitempty"`
	SinkID       *string `json:"sink_id,omitempty"`
	Environment  *string `json:"environment,omitempty"`
	TargetMode   *string `json:"target_mode,omitempty"`
}

func (c *Client) GetPolicy(ctx context.Context, id string) (*Policy, error) {
	var out Policy
	if err := c.doJSON(ctx, http.MethodGet, "/api/policies/"+url.PathEscape(id), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) CreatePolicy(ctx context.Context, req CreatePolicyRequest) (*Policy, error) {
	var out Policy
	if err := c.doJSON(ctx, http.MethodPost, "/api/policies", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) UpdatePolicy(ctx context.Context, id string, req UpdatePolicyRequest) (*Policy, error) {
	var out Policy
	if err := c.doJSON(ctx, http.MethodPatch, "/api/policies/"+url.PathEscape(id), req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) ArchivePolicy(ctx context.Context, id string) (*Policy, error) {
	var out Policy
	if err := c.doJSON(ctx, http.MethodPost, "/api/policies/"+url.PathEscape(id)+"/archive", nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

type PolicyVersion struct {
	ID             string          `json:"id"`
	PolicyID       string          `json:"policy_id"`
	Version        int64           `json:"version"`
	State          string          `json:"state"`
	Definition     json.RawMessage `json:"definition"`
	DefinitionHash string          `json:"definition_hash"`
	CreatedAt      string          `json:"created_at"`
	SubmittedAt    *string         `json:"submitted_at,omitempty"`
	FinalizedAt    *string         `json:"finalized_at,omitempty"`
}

type CreatePolicyVersionRequest struct {
	Definition json.RawMessage `json:"definition"`
}

func (c *Client) ListPolicyVersions(ctx context.Context, policyID string) ([]PolicyVersion, error) {
	var out []PolicyVersion
	if err := c.doJSON(ctx, http.MethodGet, "/api/policies/"+url.PathEscape(policyID)+"/versions", nil, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Client) CreatePolicyVersion(ctx context.Context, policyID string, req CreatePolicyVersionRequest) (*PolicyVersion, error) {
	var out PolicyVersion
	if err := c.doJSON(ctx, http.MethodPost, "/api/policies/"+url.PathEscape(policyID)+"/versions", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) SubmitPolicyVersion(ctx context.Context, policyID string, version int64) (*PolicyVersion, error) {
	var out PolicyVersion
	path := fmt.Sprintf("/api/policies/%s/versions/%d/submit", url.PathEscape(policyID), version)
	if err := c.doJSON(ctx, http.MethodPost, path, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// ---------------- Pipelines ----------------

type Pipeline struct {
	ID               string  `json:"id"`
	Name             string  `json:"name"`
	ConnectionID     string  `json:"connection_id"`
	SinkID           string  `json:"sink_id"`
	PolicyID         string  `json:"policy_id"`
	PolicyVersion    int64   `json:"policy_version"`
	TargetMode       string  `json:"target_mode"`
	ScheduleCron     *string `json:"schedule_cron,omitempty"`
	ScheduleTimezone *string `json:"schedule_timezone,omitempty"`
	CreatedAt        string  `json:"created_at"`
}

type CreatePipelineRequest struct {
	Name             string  `json:"name"`
	ConnectionID     string  `json:"connection_id"`
	SinkID           string  `json:"sink_id"`
	PolicyID         string  `json:"policy_id"`
	PolicyVersion    int64   `json:"policy_version"`
	TargetMode       string  `json:"target_mode"`
	ScheduleCron     *string `json:"schedule_cron,omitempty"`
	ScheduleTimezone *string `json:"schedule_timezone,omitempty"`
}

type UpdatePipelineRequest struct {
	Name             *string `json:"name,omitempty"`
	ConnectionID     *string `json:"connection_id,omitempty"`
	SinkID           *string `json:"sink_id,omitempty"`
	PolicyID         *string `json:"policy_id,omitempty"`
	PolicyVersion    *int64  `json:"policy_version,omitempty"`
	TargetMode       *string `json:"target_mode,omitempty"`
	ScheduleCron     *string `json:"schedule_cron,omitempty"`
	ScheduleTimezone *string `json:"schedule_timezone,omitempty"`
}

func (c *Client) GetPipeline(ctx context.Context, id string) (*Pipeline, error) {
	var out Pipeline
	if err := c.doJSON(ctx, http.MethodGet, "/api/pipelines/"+url.PathEscape(id), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) CreatePipeline(ctx context.Context, req CreatePipelineRequest) (*Pipeline, error) {
	var out Pipeline
	if err := c.doJSON(ctx, http.MethodPost, "/api/pipelines", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) UpdatePipeline(ctx context.Context, id string, req UpdatePipelineRequest) (*Pipeline, error) {
	var out Pipeline
	if err := c.doJSON(ctx, http.MethodPatch, "/api/pipelines/"+url.PathEscape(id), req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) DeletePipeline(ctx context.Context, id string) error {
	return c.doJSON(ctx, http.MethodDelete, "/api/pipelines/"+url.PathEscape(id), nil, nil)
}

// ---------------- Keys / Secret Refs ----------------

type SecretRef struct {
	ID             string  `json:"id"`
	Name           string  `json:"name"`
	Purpose        string  `json:"purpose"`
	KekID          string  `json:"kek_id"`
	Algorithm      string  `json:"algorithm"`
	StorageBackend string  `json:"storage_backend"`
	ExternalRef    *string `json:"external_ref,omitempty"`
	Version        int64   `json:"version"`
	CreatedAt      string  `json:"created_at"`
}

type CreateSecretRequest struct {
	Name           string  `json:"name"`
	Purpose        string  `json:"purpose"`
	KekID          *string `json:"kek_id,omitempty"`
	StorageBackend string  `json:"storage_backend,omitempty"`
	ExternalRef    *string `json:"external_ref,omitempty"`
	CiphertextHex  *string `json:"ciphertext_hex,omitempty"`
	WrappedDekHex  *string `json:"wrapped_dek_hex,omitempty"`
}

type UpdateSecretRequest struct {
	Name           *string `json:"name,omitempty"`
	KekID          *string `json:"kek_id,omitempty"`
	StorageBackend *string `json:"storage_backend,omitempty"`
	ExternalRef    *string `json:"external_ref,omitempty"`
	Reason         string  `json:"reason"`
}

func (c *Client) GetKey(ctx context.Context, id string) (*SecretRef, error) {
	var out SecretRef
	if err := c.doJSON(ctx, http.MethodGet, "/api/keys/"+url.PathEscape(id), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) CreateKey(ctx context.Context, req CreateSecretRequest) (*SecretRef, error) {
	var out SecretRef
	if err := c.doJSON(ctx, http.MethodPost, "/api/keys", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) UpdateKey(ctx context.Context, id string, req UpdateSecretRequest) (*SecretRef, error) {
	var out SecretRef
	if err := c.doJSON(ctx, http.MethodPatch, "/api/keys/"+url.PathEscape(id), req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) DeleteKey(ctx context.Context, id string) error {
	return c.doJSON(ctx, http.MethodDelete, "/api/keys/"+url.PathEscape(id), nil, nil)
}

// ---------------- Notification Channels ----------------

type NotificationChannel struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Kind         string   `json:"kind"`
	URL          string   `json:"url"`
	Recipients   []string `json:"recipients"`
	Events       []string `json:"events"`
	PipelineIDs  []string `json:"pipeline_ids"`
	Environments []string `json:"environments"`
	Enabled      bool     `json:"enabled"`
	SecretID     *string  `json:"secret_id,omitempty"`
	CreatedAt    string   `json:"created_at"`
}

type CreateNotificationChannelRequest struct {
	Name         string   `json:"name"`
	Kind         string   `json:"kind"`
	URL          string   `json:"url,omitempty"`
	Recipients   []string `json:"recipients,omitempty"`
	Events       []string `json:"events"`
	PipelineIDs  []string `json:"pipeline_ids,omitempty"`
	Environments []string `json:"environments,omitempty"`
	Enabled      bool     `json:"enabled"`
	SecretID     *string  `json:"secret_id,omitempty"`
}

type UpdateNotificationChannelRequest struct {
	Name         *string  `json:"name,omitempty"`
	Kind         *string  `json:"kind,omitempty"`
	URL          *string  `json:"url,omitempty"`
	Recipients   []string `json:"recipients,omitempty"`
	Events       []string `json:"events,omitempty"`
	PipelineIDs  []string `json:"pipeline_ids,omitempty"`
	Environments []string `json:"environments,omitempty"`
	Enabled      *bool    `json:"enabled,omitempty"`
	SecretID     *string  `json:"secret_id,omitempty"`
}

func (c *Client) GetNotificationChannel(ctx context.Context, id string) (*NotificationChannel, error) {
	var out NotificationChannel
	if err := c.doJSON(ctx, http.MethodGet, "/api/notifications/channels/"+url.PathEscape(id), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) CreateNotificationChannel(ctx context.Context, req CreateNotificationChannelRequest) (*NotificationChannel, error) {
	var out NotificationChannel
	if err := c.doJSON(ctx, http.MethodPost, "/api/notifications/channels", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) UpdateNotificationChannel(ctx context.Context, id string, req UpdateNotificationChannelRequest) (*NotificationChannel, error) {
	var out NotificationChannel
	if err := c.doJSON(ctx, http.MethodPatch, "/api/notifications/channels/"+url.PathEscape(id), req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) DeleteNotificationChannel(ctx context.Context, id string) error {
	return c.doJSON(ctx, http.MethodDelete, "/api/notifications/channels/"+url.PathEscape(id), nil, nil)
}
