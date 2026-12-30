package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/gaurav46/unbak/terraform-provider-unbak/internal/client"
	"github.com/hashicorp/terraform-plugin-framework/providerserver"
	"github.com/hashicorp/terraform-plugin-go/tfprotov6"
	"github.com/hashicorp/terraform-plugin-go/tftypes"
)

func newTestServer(t *testing.T) tfprotov6.ProviderServer {
	t.Helper()
	srv, err := providerserver.NewProtocol6WithError(New("test")())()
	if err != nil {
		t.Fatalf("failed to create protocol6 provider server: %v", err)
	}
	return srv
}

func assertNoDiagErrors(t *testing.T, op string, diags []*tfprotov6.Diagnostic) {
	t.Helper()
	for _, d := range diags {
		if d.Severity == tfprotov6.DiagnosticSeverityError {
			t.Fatalf("%s returned error diagnostic: %s: %s", op, d.Summary, d.Detail)
		}
	}
}

func schemaAttr(t *testing.T, s *tfprotov6.Schema, name string) *tfprotov6.SchemaAttribute {
	t.Helper()
	for _, attr := range s.Block.Attributes {
		if attr.Name == name {
			return attr
		}
	}
	t.Fatalf("attribute %q not found in schema", name)
	return nil
}

func schemaToObjectType(s *tfprotov6.Schema) tftypes.Object {
	attrTypes := make(map[string]tftypes.Type, len(s.Block.Attributes))
	for _, a := range s.Block.Attributes {
		attrTypes[a.Name] = a.Type
	}
	return tftypes.Object{AttributeTypes: attrTypes}
}

func makeDynamicValue(t *testing.T, objType tftypes.Object, vals map[string]tftypes.Value) *tfprotov6.DynamicValue {
	t.Helper()
	full := make(map[string]tftypes.Value, len(objType.AttributeTypes))
	for name, typ := range objType.AttributeTypes {
		if v, ok := vals[name]; ok {
			full[name] = v
		} else {
			full[name] = tftypes.NewValue(typ, nil)
		}
	}
	dv, err := tfprotov6.NewDynamicValue(objType, tftypes.NewValue(objType, full))
	if err != nil {
		t.Fatalf("NewDynamicValue failed: %v", err)
	}
	return &dv
}

func decodeDynamicValue(t *testing.T, objType tftypes.Object, dv *tfprotov6.DynamicValue) map[string]tftypes.Value {
	t.Helper()
	val, err := dv.Unmarshal(objType)
	if err != nil {
		t.Fatalf("Unmarshal DynamicValue failed: %v", err)
	}
	var out map[string]tftypes.Value
	if err := val.As(&out); err != nil {
		t.Fatalf("DynamicValue As map failed: %v", err)
	}
	return out
}

func strAttr(t *testing.T, m map[string]tftypes.Value, key string) string {
	t.Helper()
	v, ok := m[key]
	if !ok {
		t.Fatalf("missing attribute %q", key)
	}
	var s string
	if err := v.As(&s); err != nil {
		t.Fatalf("attribute %q is not string: %v", key, err)
	}
	return s
}

func intAttr(t *testing.T, m map[string]tftypes.Value, key string) int64 {
	t.Helper()
	v, ok := m[key]
	if !ok {
		t.Fatalf("missing attribute %q", key)
	}
	var bf *big.Float
	if err := v.As(&bf); err != nil {
		t.Fatalf("attribute %q is not number: %v", key, err)
	}
	n, _ := bf.Int64()
	return n
}

func configureProvider(t *testing.T, ctx context.Context, srv tfprotov6.ProviderServer, schemas *tfprotov6.GetProviderSchemaResponse, endpoint, token string) {
	t.Helper()
	provType := schemaToObjectType(schemas.Provider)
	cfg := makeDynamicValue(t, provType, map[string]tftypes.Value{
		"endpoint":             tftypes.NewValue(tftypes.String, endpoint),
		"token":                tftypes.NewValue(tftypes.String, token),
		"insecure_skip_verify": tftypes.NewValue(tftypes.Bool, false),
	})
	resp, err := srv.ConfigureProvider(ctx, &tfprotov6.ConfigureProviderRequest{Config: cfg})
	if err != nil {
		t.Fatalf("ConfigureProvider RPC failed: %v", err)
	}
	assertNoDiagErrors(t, "ConfigureProvider", resp.Diagnostics)
}

func applyCreate(t *testing.T, ctx context.Context, srv tfprotov6.ProviderServer, schemas *tfprotov6.GetProviderSchemaResponse, typeName string, cfgVals map[string]tftypes.Value) (*tfprotov6.DynamicValue, map[string]tftypes.Value) {
	t.Helper()
	objType := schemaToObjectType(schemas.ResourceSchemas[typeName])
	nullState, err := tfprotov6.NewDynamicValue(objType, tftypes.NewValue(objType, nil))
	if err != nil {
		t.Fatalf("null state: %v", err)
	}
	cfgDV := makeDynamicValue(t, objType, cfgVals)

	planResp, err := srv.PlanResourceChange(ctx, &tfprotov6.PlanResourceChangeRequest{
		TypeName:         typeName,
		PriorState:       &nullState,
		ProposedNewState: cfgDV,
		Config:           cfgDV,
	})
	if err != nil {
		t.Fatalf("PlanResourceChange(%s create) failed: %v", typeName, err)
	}
	assertNoDiagErrors(t, "PlanResourceChange("+typeName+" create)", planResp.Diagnostics)

	applyResp, err := srv.ApplyResourceChange(ctx, &tfprotov6.ApplyResourceChangeRequest{
		TypeName:     typeName,
		PriorState:   &nullState,
		PlannedState: planResp.PlannedState,
		Config:       cfgDV,
	})
	if err != nil {
		t.Fatalf("ApplyResourceChange(%s create) failed: %v", typeName, err)
	}
	assertNoDiagErrors(t, "ApplyResourceChange("+typeName+" create)", applyResp.Diagnostics)

	return applyResp.NewState, decodeDynamicValue(t, objType, applyResp.NewState)
}

func applyUpdate(t *testing.T, ctx context.Context, srv tfprotov6.ProviderServer, schemas *tfprotov6.GetProviderSchemaResponse, typeName string, priorState *tfprotov6.DynamicValue, newVals map[string]tftypes.Value) (*tfprotov6.DynamicValue, map[string]tftypes.Value) {
	t.Helper()
	objType := schemaToObjectType(schemas.ResourceSchemas[typeName])
	priorMap := decodeDynamicValue(t, objType, priorState)
	merged := make(map[string]tftypes.Value, len(priorMap))
	for k, v := range priorMap {
		merged[k] = v
	}
	for k, v := range newVals {
		merged[k] = v
	}
	proposedDV := makeDynamicValue(t, objType, merged)
	cfgDV := makeDynamicValue(t, objType, newVals)

	planResp, err := srv.PlanResourceChange(ctx, &tfprotov6.PlanResourceChangeRequest{
		TypeName:         typeName,
		PriorState:       priorState,
		ProposedNewState: proposedDV,
		Config:           cfgDV,
	})
	if err != nil {
		t.Fatalf("PlanResourceChange(%s update) failed: %v", typeName, err)
	}
	assertNoDiagErrors(t, "PlanResourceChange("+typeName+" update)", planResp.Diagnostics)

	applyResp, err := srv.ApplyResourceChange(ctx, &tfprotov6.ApplyResourceChangeRequest{
		TypeName:     typeName,
		PriorState:   priorState,
		PlannedState: planResp.PlannedState,
		Config:       cfgDV,
	})
	if err != nil {
		t.Fatalf("ApplyResourceChange(%s update) failed: %v", typeName, err)
	}
	assertNoDiagErrors(t, "ApplyResourceChange("+typeName+" update)", applyResp.Diagnostics)

	return applyResp.NewState, decodeDynamicValue(t, objType, applyResp.NewState)
}

func applyDelete(t *testing.T, ctx context.Context, srv tfprotov6.ProviderServer, schemas *tfprotov6.GetProviderSchemaResponse, typeName string, priorState *tfprotov6.DynamicValue) {
	t.Helper()
	objType := schemaToObjectType(schemas.ResourceSchemas[typeName])
	nullState, err := tfprotov6.NewDynamicValue(objType, tftypes.NewValue(objType, nil))
	if err != nil {
		t.Fatalf("null state: %v", err)
	}
	applyResp, err := srv.ApplyResourceChange(ctx, &tfprotov6.ApplyResourceChangeRequest{
		TypeName:     typeName,
		PriorState:   priorState,
		PlannedState: &nullState,
		Config:       &nullState,
	})
	if err != nil {
		t.Fatalf("ApplyResourceChange(%s delete) failed: %v", typeName, err)
	}
	assertNoDiagErrors(t, "ApplyResourceChange("+typeName+" delete)", applyResp.Diagnostics)
}

func importAndRead(t *testing.T, ctx context.Context, srv tfprotov6.ProviderServer, schemas *tfprotov6.GetProviderSchemaResponse, typeName, importID string) map[string]tftypes.Value {
	t.Helper()
	objType := schemaToObjectType(schemas.ResourceSchemas[typeName])
	impResp, err := srv.ImportResourceState(ctx, &tfprotov6.ImportResourceStateRequest{
		TypeName: typeName,
		ID:       importID,
	})
	if err != nil {
		t.Fatalf("ImportResourceState(%s) failed: %v", typeName, err)
	}
	assertNoDiagErrors(t, "ImportResourceState("+typeName+")", impResp.Diagnostics)
	if len(impResp.ImportedResources) != 1 {
		t.Fatalf("ImportResourceState(%s) returned %d resources, want 1", typeName, len(impResp.ImportedResources))
	}

	readResp, err := srv.ReadResource(ctx, &tfprotov6.ReadResourceRequest{
		TypeName:     typeName,
		CurrentState: impResp.ImportedResources[0].State,
	})
	if err != nil {
		t.Fatalf("ReadResource(%s after import) failed: %v", typeName, err)
	}
	assertNoDiagErrors(t, "ReadResource("+typeName+" after import)", readResp.Diagnostics)
	return decodeDynamicValue(t, objType, readResp.NewState)
}

func readDataSource(t *testing.T, ctx context.Context, srv tfprotov6.ProviderServer, schemas *tfprotov6.GetProviderSchemaResponse, typeName string, cfgVals map[string]tftypes.Value) map[string]tftypes.Value {
	t.Helper()
	objType := schemaToObjectType(schemas.DataSourceSchemas[typeName])
	cfgDV := makeDynamicValue(t, objType, cfgVals)
	resp, err := srv.ReadDataSource(ctx, &tfprotov6.ReadDataSourceRequest{
		TypeName: typeName,
		Config:   cfgDV,
	})
	if err != nil {
		t.Fatalf("ReadDataSource(%s) failed: %v", typeName, err)
	}
	assertNoDiagErrors(t, "ReadDataSource("+typeName+")", resp.Diagnostics)
	return decodeDynamicValue(t, objType, resp.State)
}

func TestProviderSchemaAndSensitivity(t *testing.T) {
	ctx := context.Background()
	srv := newTestServer(t)

	schemas, err := srv.GetProviderSchema(ctx, &tfprotov6.GetProviderSchemaRequest{})
	if err != nil {
		t.Fatalf("GetProviderSchema failed: %v", err)
	}
	assertNoDiagErrors(t, "GetProviderSchema", schemas.Diagnostics)

	expectedTypes := []string{
		"unbak_connection",
		"unbak_sink",
		"unbak_policy",
		"unbak_policy_version",
		"unbak_pipeline",
		"unbak_key_ref",
		"unbak_notification_channel",
	}
	for _, typ := range expectedTypes {
		if _, ok := schemas.ResourceSchemas[typ]; !ok {
			t.Errorf("missing resource schema %q", typ)
		}
		if _, ok := schemas.DataSourceSchemas[typ]; !ok {
			t.Errorf("missing data source schema %q", typ)
		}
	}

	if !schemaAttr(t, schemas.Provider, "token").Sensitive {
		t.Errorf("provider.token must be marked Sensitive")
	}
	if !schemaAttr(t, schemas.ResourceSchemas["unbak_key_ref"], "ciphertext_hex").Sensitive {
		t.Errorf("unbak_key_ref.ciphertext_hex must be marked Sensitive")
	}
	if !schemaAttr(t, schemas.ResourceSchemas["unbak_key_ref"], "wrapped_dek_hex").Sensitive {
		t.Errorf("unbak_key_ref.wrapped_dek_hex must be marked Sensitive")
	}
	if !schemaAttr(t, schemas.ResourceSchemas["unbak_notification_channel"], "url").Sensitive {
		t.Errorf("unbak_notification_channel.url must be marked Sensitive")
	}
	if !schemaAttr(t, schemas.DataSourceSchemas["unbak_notification_channel"], "url").Sensitive {
		t.Errorf("data.unbak_notification_channel.url must be marked Sensitive")
	}
}

func TestProtocol6OfflineLifecycle(t *testing.T) {
	var mu sync.Mutex
	conns := map[string]*client.Connection{}

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer unbak_pqt_testtoken" {
			http.Error(w, `{"error":{"code":"unauthorized","message":"bad token"}}`, http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		mu.Lock()
		defer mu.Unlock()

		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/connections":
			var req client.CreateConnectionRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			c := &client.Connection{
				ID:        "11111111-1111-1111-1111-111111111111",
				Name:      req.Name,
				Kind:      req.Kind,
				Config:    req.Config,
				CreatedAt: "2026-01-01T00:00:00Z",
			}
			conns[c.ID] = c
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(c)
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/connections/"):
			id := strings.TrimPrefix(r.URL.Path, "/api/connections/")
			c, ok := conns[id]
			if !ok {
				http.Error(w, `{"error":{"code":"not_found","message":"missing"}}`, http.StatusNotFound)
				return
			}
			_ = json.NewEncoder(w).Encode(c)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/connections/"):
			id := strings.TrimPrefix(r.URL.Path, "/api/connections/")
			c, ok := conns[id]
			if !ok {
				http.Error(w, `{"error":{"code":"not_found","message":"missing"}}`, http.StatusNotFound)
				return
			}
			var req client.UpdateConnectionRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			if req.Name != nil {
				c.Name = *req.Name
			}
			if req.Config != nil {
				c.Config = *req.Config
			}
			_ = json.NewEncoder(w).Encode(c)
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/api/connections/"):
			id := strings.TrimPrefix(r.URL.Path, "/api/connections/")
			delete(conns, id)
			w.WriteHeader(http.StatusNoContent)
		default:
			http.Error(w, `{"error":{"code":"not_found","message":"unhandled"}}`, http.StatusNotFound)
		}
	}))
	defer ts.Close()

	ctx := context.Background()
	srv := newTestServer(t)
	schemas, err := srv.GetProviderSchema(ctx, &tfprotov6.GetProviderSchemaRequest{})
	if err != nil {
		t.Fatalf("GetProviderSchema failed: %v", err)
	}
	configureProvider(t, ctx, srv, schemas, ts.URL, "unbak_pqt_testtoken")

	// Create
	stateDV, state := applyCreate(t, ctx, srv, schemas, "unbak_connection", map[string]tftypes.Value{
		"name":        tftypes.NewValue(tftypes.String, "offline-pg"),
		"kind":        tftypes.NewValue(tftypes.String, "postgres"),
		"config_json": tftypes.NewValue(tftypes.String, `{"host":"localhost"}`),
	})
	connID := strAttr(t, state, "id")
	if connID == "" {
		t.Fatalf("expected non-empty connection id")
	}

	// Simulate out-of-band drift and verify ReadResource detects it
	mu.Lock()
	conns[connID].Name = "drifted-pg"
	mu.Unlock()

	readResp, err := srv.ReadResource(ctx, &tfprotov6.ReadResourceRequest{
		TypeName:     "unbak_connection",
		CurrentState: stateDV,
	})
	if err != nil {
		t.Fatalf("ReadResource failed: %v", err)
	}
	assertNoDiagErrors(t, "ReadResource", readResp.Diagnostics)
	refreshed := decodeDynamicValue(t, schemaToObjectType(schemas.ResourceSchemas["unbak_connection"]), readResp.NewState)
	if got := strAttr(t, refreshed, "name"); got != "drifted-pg" {
		t.Fatalf("expected drift detection name=drifted-pg, got %q", got)
	}

	// Update back to desired name
	stateDV, state = applyUpdate(t, ctx, srv, schemas, "unbak_connection", readResp.NewState, map[string]tftypes.Value{
		"name":        tftypes.NewValue(tftypes.String, "reconciled-pg"),
		"kind":        tftypes.NewValue(tftypes.String, "postgres"),
		"config_json": tftypes.NewValue(tftypes.String, `{"host":"localhost"}`),
	})
	if got := strAttr(t, state, "name"); got != "reconciled-pg" {
		t.Fatalf("expected updated name=reconciled-pg, got %q", got)
	}

	// Import + Data Source
	imported := importAndRead(t, ctx, srv, schemas, "unbak_connection", connID)
	if got := strAttr(t, imported, "name"); got != "reconciled-pg" {
		t.Fatalf("imported name=%q, want reconciled-pg", got)
	}
	ds := readDataSource(t, ctx, srv, schemas, "unbak_connection", map[string]tftypes.Value{
		"id": tftypes.NewValue(tftypes.String, connID),
	})
	if got := strAttr(t, ds, "name"); got != "reconciled-pg" {
		t.Fatalf("data source name=%q, want reconciled-pg", got)
	}

	// Delete
	applyDelete(t, ctx, srv, schemas, "unbak_connection", stateDV)
}

// TestAccLiveUnbakServer exercises all 7 resources, all 7 data sources, import,
// drift detection, and four-eyes policy governance against a live unbak-server.
func TestAccLiveUnbakServer(t *testing.T) {
	endpoint := strings.TrimSpace(os.Getenv("UNBAK_ACC_SERVER_URL"))
	token := strings.TrimSpace(os.Getenv("UNBAK_ACC_TOKEN"))
	approverToken := strings.TrimSpace(os.Getenv("UNBAK_ACC_APPROVER_TOKEN"))
	if endpoint == "" || token == "" {
		t.Skip("set UNBAK_ACC_SERVER_URL and UNBAK_ACC_TOKEN to run live acceptance tests")
	}

	ctx := context.Background()
	srv := newTestServer(t)
	schemas, err := srv.GetProviderSchema(ctx, &tfprotov6.GetProviderSchemaRequest{})
	if err != nil {
		t.Fatalf("GetProviderSchema failed: %v", err)
	}
	configureProvider(t, ctx, srv, schemas, endpoint, token)

	// 1. unbak_key_ref
	keyStateDV, keyState := applyCreate(t, ctx, srv, schemas, "unbak_key_ref", map[string]tftypes.Value{
		"name":            tftypes.NewValue(tftypes.String, "tf-acc-key"),
		"purpose":         tftypes.NewValue(tftypes.String, "connection_credential"),
		"storage_backend": tftypes.NewValue(tftypes.String, "hashicorp_vault"),
		"external_ref":    tftypes.NewValue(tftypes.String, "secret/data/tf-acc"),
	})
	keyID := strAttr(t, keyState, "id")
	keyStateDV, keyState = applyUpdate(t, ctx, srv, schemas, "unbak_key_ref", keyStateDV, map[string]tftypes.Value{
		"name":            tftypes.NewValue(tftypes.String, "tf-acc-key-renamed"),
		"purpose":         tftypes.NewValue(tftypes.String, "connection_credential"),
		"storage_backend": tftypes.NewValue(tftypes.String, "hashicorp_vault"),
		"external_ref":    tftypes.NewValue(tftypes.String, "secret/data/tf-acc"),
		"update_reason":   tftypes.NewValue(tftypes.String, "Terraform acceptance rename"),
	})
	if got := strAttr(t, keyState, "name"); got != "tf-acc-key-renamed" {
		t.Fatalf("key rename failed: got %q", got)
	}
	impKey := importAndRead(t, ctx, srv, schemas, "unbak_key_ref", keyID)
	if strAttr(t, impKey, "name") != "tf-acc-key-renamed" {
		t.Fatalf("imported key mismatch")
	}
	dsKey := readDataSource(t, ctx, srv, schemas, "unbak_key_ref", map[string]tftypes.Value{
		"id": tftypes.NewValue(tftypes.String, keyID),
	})
	if strAttr(t, dsKey, "name") != "tf-acc-key-renamed" {
		t.Fatalf("data source key mismatch")
	}

	// 2. unbak_connection (with out-of-band drift detection)
	connStateDV, connState := applyCreate(t, ctx, srv, schemas, "unbak_connection", map[string]tftypes.Value{
		"name":        tftypes.NewValue(tftypes.String, "tf-acc-conn"),
		"kind":        tftypes.NewValue(tftypes.String, "postgres"),
		"config_json": tftypes.NewValue(tftypes.String, `{"host":"localhost","port":5432}`),
	})
	connID := strAttr(t, connState, "id")

	// Out-of-band mutation via API client to prove drift detection
	rawClient, err := client.New(endpoint, token, false)
	if err != nil {
		t.Fatalf("client.New failed: %v", err)
	}
	driftedName := "tf-acc-conn-drifted"
	if _, err := rawClient.UpdateConnection(ctx, connID, client.UpdateConnectionRequest{Name: &driftedName}); err != nil {
		t.Fatalf("out-of-band UpdateConnection failed: %v", err)
	}
	readConnResp, err := srv.ReadResource(ctx, &tfprotov6.ReadResourceRequest{
		TypeName:     "unbak_connection",
		CurrentState: connStateDV,
	})
	if err != nil {
		t.Fatalf("ReadResource(connection) failed: %v", err)
	}
	assertNoDiagErrors(t, "ReadResource(connection)", readConnResp.Diagnostics)
	driftedState := decodeDynamicValue(t, schemaToObjectType(schemas.ResourceSchemas["unbak_connection"]), readConnResp.NewState)
	if got := strAttr(t, driftedState, "name"); got != driftedName {
		t.Fatalf("drift detection failed: got %q, want %q", got, driftedName)
	}
	connStateDV, connState = applyUpdate(t, ctx, srv, schemas, "unbak_connection", readConnResp.NewState, map[string]tftypes.Value{
		"name":        tftypes.NewValue(tftypes.String, "tf-acc-conn"),
		"kind":        tftypes.NewValue(tftypes.String, "postgres"),
		"config_json": tftypes.NewValue(tftypes.String, `{"host":"localhost","port":5432}`),
	})
	if strAttr(t, connState, "name") != "tf-acc-conn" {
		t.Fatalf("drift reconciliation failed")
	}
	_ = importAndRead(t, ctx, srv, schemas, "unbak_connection", connID)
	_ = readDataSource(t, ctx, srv, schemas, "unbak_connection", map[string]tftypes.Value{
		"id": tftypes.NewValue(tftypes.String, connID),
	})

	// 3. unbak_sink
	_, sinkState := applyCreate(t, ctx, srv, schemas, "unbak_sink", map[string]tftypes.Value{
		"name":             tftypes.NewValue(tftypes.String, "tf-acc-sink"),
		"kind":             tftypes.NewValue(tftypes.String, "parquet_lake"),
		"object_store_url": tftypes.NewValue(tftypes.String, "file:///tmp/unbak-tf-acc"),
		"config_json":      tftypes.NewValue(tftypes.String, `{"format":"parquet"}`),
	})
	sinkID := strAttr(t, sinkState, "id")
	_ = importAndRead(t, ctx, srv, schemas, "unbak_sink", sinkID)
	_ = readDataSource(t, ctx, srv, schemas, "unbak_sink", map[string]tftypes.Value{
		"id": tftypes.NewValue(tftypes.String, sinkID),
	})

	// 4. unbak_policy
	polStateDV, polState := applyCreate(t, ctx, srv, schemas, "unbak_policy", map[string]tftypes.Value{
		"name":          tftypes.NewValue(tftypes.String, "tf-acc-policy"),
		"description":   tftypes.NewValue(tftypes.String, "Acceptance test policy"),
		"connection_id": tftypes.NewValue(tftypes.String, connID),
		"sink_id":       tftypes.NewValue(tftypes.String, sinkID),
		"environment":   tftypes.NewValue(tftypes.String, "lower-env"),
		"target_mode":   tftypes.NewValue(tftypes.String, "lake"),
	})
	policyID := strAttr(t, polState, "id")
	_ = importAndRead(t, ctx, srv, schemas, "unbak_policy", policyID)
	_ = readDataSource(t, ctx, srv, schemas, "unbak_policy", map[string]tftypes.Value{
		"id": tftypes.NewValue(tftypes.String, policyID),
	})

	// 5. unbak_policy_version (verifies four-eyes: stops at in_review, never self-approves)
	pvDef := `{"tables":[{"schema_name":"public","table_name":"users","columns":[{"column":"email","action":"redact","classification":"pii"}]}]}`
	pvStateDV, pvState := applyCreate(t, ctx, srv, schemas, "unbak_policy_version", map[string]tftypes.Value{
		"policy_id":         tftypes.NewValue(tftypes.String, policyID),
		"definition_json":   tftypes.NewValue(tftypes.String, pvDef),
		"submit_for_review": tftypes.NewValue(tftypes.Bool, true),
	})
	pvVer := intAttr(t, pvState, "version")
	if got := strAttr(t, pvState, "state"); got != "in_review" {
		t.Fatalf("expected four-eyes state=in_review, got %q", got)
	}
	impPV := importAndRead(t, ctx, srv, schemas, "unbak_policy_version", fmt.Sprintf("%s/%d", policyID, pvVer))
	if strAttr(t, impPV, "state") != "in_review" {
		t.Fatalf("imported policy version state mismatch")
	}
	dsPV := readDataSource(t, ctx, srv, schemas, "unbak_policy_version", map[string]tftypes.Value{
		"policy_id": tftypes.NewValue(tftypes.String, policyID),
		"version":   tftypes.NewValue(tftypes.Number, pvVer),
	})
	if strAttr(t, dsPV, "state") != "in_review" {
		t.Fatalf("data source policy version state mismatch")
	}

	// 6. Four-eyes approval by distinct approver + unbak_pipeline
	if approverToken != "" {
		approveReq, err := http.NewRequestWithContext(
			ctx,
			http.MethodPost,
			fmt.Sprintf("%s/api/policies/%s/versions/%d/approve", strings.TrimRight(endpoint, "/"), policyID, pvVer),
			strings.NewReader(`{"comment":"approved by distinct approver"}`),
		)
		if err != nil {
			t.Fatalf("build approve request: %v", err)
		}
		approveReq.Header.Set("Authorization", "Bearer "+approverToken)
		approveReq.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(approveReq)
		if err != nil {
			t.Fatalf("approve HTTP call failed: %v", err)
		}
		resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			t.Fatalf("expected 2xx from distinct approver, got HTTP %d", resp.StatusCode)
		}

		// Verify ReadResource observes approved state
		readPVResp, err := srv.ReadResource(ctx, &tfprotov6.ReadResourceRequest{
			TypeName:     "unbak_policy_version",
			CurrentState: pvStateDV,
		})
		if err != nil {
			t.Fatalf("ReadResource(policy_version) failed: %v", err)
		}
		assertNoDiagErrors(t, "ReadResource(policy_version)", readPVResp.Diagnostics)
		approvedPV := decodeDynamicValue(t, schemaToObjectType(schemas.ResourceSchemas["unbak_policy_version"]), readPVResp.NewState)
		if got := strAttr(t, approvedPV, "state"); got != "approved" {
			t.Fatalf("expected state=approved after distinct approver, got %q", got)
		}

		// Create unbak_pipeline bound to approved version
		pipeStateDV, pipeState := applyCreate(t, ctx, srv, schemas, "unbak_pipeline", map[string]tftypes.Value{
			"name":           tftypes.NewValue(tftypes.String, "tf-acc-pipeline"),
			"connection_id":  tftypes.NewValue(tftypes.String, connID),
			"sink_id":        tftypes.NewValue(tftypes.String, sinkID),
			"policy_id":      tftypes.NewValue(tftypes.String, policyID),
			"policy_version": tftypes.NewValue(tftypes.Number, pvVer),
			"target_mode":    tftypes.NewValue(tftypes.String, "lake"),
		})
		pipeID := strAttr(t, pipeState, "id")
		_ = importAndRead(t, ctx, srv, schemas, "unbak_pipeline", pipeID)
		_ = readDataSource(t, ctx, srv, schemas, "unbak_pipeline", map[string]tftypes.Value{
			"id": tftypes.NewValue(tftypes.String, pipeID),
		})
		applyDelete(t, ctx, srv, schemas, "unbak_pipeline", pipeStateDV)
	}

	// 7. unbak_notification_channel
	eventsList := tftypes.NewValue(tftypes.List{ElementType: tftypes.String}, []tftypes.Value{
		tftypes.NewValue(tftypes.String, "run_failed"),
	})
	chStateDV, chState := applyCreate(t, ctx, srv, schemas, "unbak_notification_channel", map[string]tftypes.Value{
		"name":    tftypes.NewValue(tftypes.String, "tf-acc-webhook"),
		"kind":    tftypes.NewValue(tftypes.String, "generic_webhook"),
		"url":     tftypes.NewValue(tftypes.String, "https://hooks.example.com/tf-acc"),
		"events":  eventsList,
		"enabled": tftypes.NewValue(tftypes.Bool, true),
	})
	chID := strAttr(t, chState, "id")
	_ = importAndRead(t, ctx, srv, schemas, "unbak_notification_channel", chID)
	_ = readDataSource(t, ctx, srv, schemas, "unbak_notification_channel", map[string]tftypes.Value{
		"id": tftypes.NewValue(tftypes.String, chID),
	})

	// Cleanup (delete notification channel, policy version, archive policy, delete key_ref)
	applyDelete(t, ctx, srv, schemas, "unbak_notification_channel", chStateDV)
	applyDelete(t, ctx, srv, schemas, "unbak_policy_version", pvStateDV)
	applyDelete(t, ctx, srv, schemas, "unbak_policy", polStateDV)
	applyDelete(t, ctx, srv, schemas, "unbak_key_ref", keyStateDV)

	// Verify Delete on standalone connection & sink (policy-referenced ones are
	// protected by unbak-server referential integrity even after policy archive).
	tmpConnDV, _ := applyCreate(t, ctx, srv, schemas, "unbak_connection", map[string]tftypes.Value{
		"name":        tftypes.NewValue(tftypes.String, "tf-acc-conn-deletable"),
		"kind":        tftypes.NewValue(tftypes.String, "postgres"),
		"config_json": tftypes.NewValue(tftypes.String, `{"host":"localhost"}`),
	})
	applyDelete(t, ctx, srv, schemas, "unbak_connection", tmpConnDV)

	tmpSinkDV, _ := applyCreate(t, ctx, srv, schemas, "unbak_sink", map[string]tftypes.Value{
		"name":             tftypes.NewValue(tftypes.String, "tf-acc-sink-deletable"),
		"kind":             tftypes.NewValue(tftypes.String, "parquet_lake"),
		"object_store_url": tftypes.NewValue(tftypes.String, "file:///tmp/unbak-tf-del"),
		"config_json":      tftypes.NewValue(tftypes.String, `{"format":"parquet"}`),
	})
	applyDelete(t, ctx, srv, schemas, "unbak_sink", tmpSinkDV)
}
