// Package provider implements the official Terraform Plugin Framework provider for unbak.
package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/gaurav46/unbak/terraform-provider-unbak/internal/client"
	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/provider"
	"github.com/hashicorp/terraform-plugin-framework/provider/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

var _ provider.Provider = &UnbakProvider{}

// UnbakProvider implements the Terraform Plugin Framework provider interface.
type UnbakProvider struct {
	version string
}

type providerModel struct {
	Endpoint           types.String `tfsdk:"endpoint"`
	Token              types.String `tfsdk:"token"`
	InsecureSkipVerify types.Bool   `tfsdk:"insecure_skip_verify"`
	AllowInsecureHTTP  types.Bool   `tfsdk:"allow_insecure_http"`
}

// New returns a provider constructor function.
func New(version string) func() provider.Provider {
	return func() provider.Provider {
		return &UnbakProvider{version: version}
	}
}

func (p *UnbakProvider) Metadata(_ context.Context, _ provider.MetadataRequest, resp *provider.MetadataResponse) {
	resp.TypeName = "unbak"
	resp.Version = p.version
}

func (p *UnbakProvider) Schema(_ context.Context, _ provider.SchemaRequest, resp *provider.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Official OpenAPI-aligned Terraform provider for managing unbak control-plane resources.",
		Attributes: map[string]schema.Attribute{
			"endpoint": schema.StringAttribute{
				Description: "Base URL of the unbak-server control plane (e.g. https://unbak.example.com). Falls back to UNBAK_SERVER_URL.",
				Optional:    true,
			},
			"token": schema.StringAttribute{
				Description: "Bearer token (unbak_pqt_...) for authenticating to unbak-server. Falls back to UNBAK_TOKEN.",
				Optional:    true,
				Sensitive:   true,
			},
			"insecure_skip_verify": schema.BoolAttribute{
				Description: "Disable TLS certificate verification (for local development only).",
				Optional:    true,
			},
			"allow_insecure_http": schema.BoolAttribute{
				Description: "Allow plain http:// endpoints for non-loopback hosts (not recommended; bearer tokens will be sent unencrypted).",
				Optional:    true,
			},
		},
	}
}

func (p *UnbakProvider) Configure(ctx context.Context, req provider.ConfigureRequest, resp *provider.ConfigureResponse) {
	var cfg providerModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() {
		return
	}

	endpoint := strings.TrimSpace(os.Getenv("UNBAK_SERVER_URL"))
	if !cfg.Endpoint.IsNull() && !cfg.Endpoint.IsUnknown() {
		endpoint = strings.TrimSpace(cfg.Endpoint.ValueString())
	}
	if endpoint == "" {
		resp.Diagnostics.AddError(
			"Missing unbak endpoint",
			"Configure `endpoint` in the provider block or set the UNBAK_SERVER_URL environment variable.",
		)
		return
	}

	token := strings.TrimSpace(os.Getenv("UNBAK_TOKEN"))
	if !cfg.Token.IsNull() && !cfg.Token.IsUnknown() {
		token = strings.TrimSpace(cfg.Token.ValueString())
	}
	if token == "" {
		resp.Diagnostics.AddError(
			"Missing unbak bearer token",
			"Configure `token` in the provider block or set the UNBAK_TOKEN environment variable.",
		)
		return
	}

	insecure := false
	if !cfg.InsecureSkipVerify.IsNull() && !cfg.InsecureSkipVerify.IsUnknown() {
		insecure = cfg.InsecureSkipVerify.ValueBool()
	}
	allowInsecureHTTP := false
	if !cfg.AllowInsecureHTTP.IsNull() && !cfg.AllowInsecureHTTP.IsUnknown() {
		allowInsecureHTTP = cfg.AllowInsecureHTTP.ValueBool()
	}

	c, err := client.NewWithOptions(endpoint, token, client.Options{
		InsecureSkipVerify: insecure,
		AllowInsecureHTTP:  allowInsecureHTTP,
	})
	if err != nil {
		resp.Diagnostics.AddError("Failed to create unbak API client", err.Error())
		return
	}
	if allowInsecureHTTP && client.IsNonLoopbackHTTP(endpoint) {
		resp.Diagnostics.AddWarning(
			"Plaintext HTTP endpoint enabled",
			"allow_insecure_http is enabled for a non-loopback http:// endpoint. Bearer tokens and API payloads will be transmitted without TLS encryption.",
		)
	}
	resp.DataSourceData = c
	resp.ResourceData = c
}

func (p *UnbakProvider) Resources(_ context.Context) []func() resource.Resource {
	return []func() resource.Resource{
		NewConnectionResource,
		NewSinkResource,
		NewPolicyResource,
		NewPolicyVersionResource,
		NewPipelineResource,
		NewKeyRefResource,
		NewNotificationChannelResource,
	}
}

func (p *UnbakProvider) DataSources(_ context.Context) []func() datasource.DataSource {
	return []func() datasource.DataSource{
		NewConnectionDataSource,
		NewSinkDataSource,
		NewPolicyDataSource,
		NewPolicyVersionDataSource,
		NewPipelineDataSource,
		NewKeyRefDataSource,
		NewNotificationChannelDataSource,
	}
}

func extractClient(data any) (*client.Client, error) {
	if data == nil {
		return nil, nil
	}
	c, ok := data.(*client.Client)
	if !ok {
		return nil, fmt.Errorf("unexpected provider data type %T: expected *client.Client", data)
	}
	return c, nil
}

func isNotFound(err error) bool {
	return errors.Is(err, client.ErrNotFound)
}

func normalizeJSON(raw json.RawMessage) string {
	if len(raw) == 0 {
		return "{}"
	}
	var parsed any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return string(raw)
	}
	canonical, err := json.Marshal(parsed)
	if err != nil {
		return string(raw)
	}
	return string(canonical)
}

func optionalStringPointer(val types.String) *string {
	if val.IsNull() || val.IsUnknown() {
		return nil
	}
	s := val.ValueString()
	return &s
}

func nullableStringPatch(plan, state types.String) *client.NullableString {
	if plan.IsUnknown() {
		return nil
	}
	if plan.IsNull() {
		if !state.IsNull() && !state.IsUnknown() {
			return client.ClearString()
		}
		return nil
	}
	return client.SetString(plan.ValueString())
}

func stringValueOrNull(ptr *string) types.String {
	if ptr == nil || *ptr == "" {
		return types.StringNull()
	}
	return types.StringValue(*ptr)
}
