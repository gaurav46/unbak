package provider

import (
	"context"
	"fmt"

	"github.com/gaurav46/unbak/terraform-provider-unbak/internal/client"
	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/datasource/schema"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

// ---------------- unbak_connection data source ----------------

var _ datasource.DataSource = &ConnectionDataSource{}

type ConnectionDataSource struct{ client *client.Client }

func NewConnectionDataSource() datasource.DataSource { return &ConnectionDataSource{} }

func (d *ConnectionDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_connection"
}

func (d *ConnectionDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Reads a single unbak source connection by ID (GET /api/connections/{id}).",
		Attributes: map[string]schema.Attribute{
			"id":                   schema.StringAttribute{Required: true},
			"name":                 schema.StringAttribute{Computed: true},
			"kind":                 schema.StringAttribute{Computed: true},
			"config_json":          schema.StringAttribute{Computed: true},
			"secret_id":            schema.StringAttribute{Computed: true},
			"ssh_tunnel_secret_id": schema.StringAttribute{Computed: true},
			"created_at":           schema.StringAttribute{Computed: true},
		},
	}
}

func (d *ConnectionDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Data Source Configure Type", err.Error())
		return
	}
	d.client = c
}

func (d *ConnectionDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var state connectionResourceModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	conn, err := d.client.GetConnection(ctx, state.ID.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("Failed to read unbak_connection data source", err.Error())
		return
	}
	mapConnectionToModel(conn, &state)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

// ---------------- unbak_sink data source ----------------

var _ datasource.DataSource = &SinkDataSource{}

type SinkDataSource struct{ client *client.Client }

func NewSinkDataSource() datasource.DataSource { return &SinkDataSource{} }

func (d *SinkDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_sink"
}

func (d *SinkDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Reads a single unbak sink by ID (GET /api/sinks/{id}).",
		Attributes: map[string]schema.Attribute{
			"id":                   schema.StringAttribute{Required: true},
			"name":                 schema.StringAttribute{Computed: true},
			"kind":                 schema.StringAttribute{Computed: true},
			"object_store_url":     schema.StringAttribute{Computed: true},
			"config_json":          schema.StringAttribute{Computed: true},
			"secret_id":            schema.StringAttribute{Computed: true},
			"ssh_tunnel_secret_id": schema.StringAttribute{Computed: true},
			"created_at":           schema.StringAttribute{Computed: true},
		},
	}
}

func (d *SinkDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Data Source Configure Type", err.Error())
		return
	}
	d.client = c
}

func (d *SinkDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var state sinkResourceModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	sink, err := d.client.GetSink(ctx, state.ID.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("Failed to read unbak_sink data source", err.Error())
		return
	}
	mapSinkToModel(sink, &state)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

// ---------------- unbak_policy data source ----------------

var _ datasource.DataSource = &PolicyDataSource{}

type PolicyDataSource struct{ client *client.Client }

func NewPolicyDataSource() datasource.DataSource { return &PolicyDataSource{} }

func (d *PolicyDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_policy"
}

func (d *PolicyDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Reads a single unbak policy by ID (GET /api/policies/{id}).",
		Attributes: map[string]schema.Attribute{
			"id":                      schema.StringAttribute{Required: true},
			"name":                    schema.StringAttribute{Computed: true},
			"description":             schema.StringAttribute{Computed: true},
			"connection_id":           schema.StringAttribute{Computed: true},
			"sink_id":                 schema.StringAttribute{Computed: true},
			"environment":             schema.StringAttribute{Computed: true},
			"target_mode":             schema.StringAttribute{Computed: true},
			"latest_version":          schema.Int64Attribute{Computed: true},
			"latest_version_state":    schema.StringAttribute{Computed: true},
			"latest_approved_version": schema.Int64Attribute{Computed: true},
			"created_at":              schema.StringAttribute{Computed: true},
		},
	}
}

func (d *PolicyDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Data Source Configure Type", err.Error())
		return
	}
	d.client = c
}

func (d *PolicyDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var state policyResourceModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	pol, err := d.client.GetPolicy(ctx, state.ID.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("Failed to read unbak_policy data source", err.Error())
		return
	}
	mapPolicyToModel(pol, &state)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

// ---------------- unbak_policy_version data source ----------------

var _ datasource.DataSource = &PolicyVersionDataSource{}

type PolicyVersionDataSource struct{ client *client.Client }

type policyVersionDataSourceModel struct {
	ID             types.String `tfsdk:"id"`
	PolicyID       types.String `tfsdk:"policy_id"`
	Version        types.Int64  `tfsdk:"version"`
	DefinitionJSON types.String `tfsdk:"definition_json"`
	State          types.String `tfsdk:"state"`
	DefinitionHash types.String `tfsdk:"definition_hash"`
	CreatedAt      types.String `tfsdk:"created_at"`
	SubmittedAt    types.String `tfsdk:"submitted_at"`
	FinalizedAt    types.String `tfsdk:"finalized_at"`
}

func NewPolicyVersionDataSource() datasource.DataSource { return &PolicyVersionDataSource{} }

func (d *PolicyVersionDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_policy_version"
}

func (d *PolicyVersionDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Reads a specific policy version by policy_id and version number (GET /api/policies/{id}/versions).",
		Attributes: map[string]schema.Attribute{
			"id":              schema.StringAttribute{Computed: true},
			"policy_id":       schema.StringAttribute{Required: true},
			"version":         schema.Int64Attribute{Required: true},
			"definition_json": schema.StringAttribute{Computed: true},
			"state":           schema.StringAttribute{Computed: true},
			"definition_hash": schema.StringAttribute{Computed: true},
			"created_at":      schema.StringAttribute{Computed: true},
			"submitted_at":    schema.StringAttribute{Computed: true},
			"finalized_at":    schema.StringAttribute{Computed: true},
		},
	}
}

func (d *PolicyVersionDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Data Source Configure Type", err.Error())
		return
	}
	d.client = c
}

func (d *PolicyVersionDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var state policyVersionDataSourceModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	versions, err := d.client.ListPolicyVersions(ctx, state.PolicyID.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("Failed to read unbak_policy_version data source", err.Error())
		return
	}
	for i := range versions {
		if versions[i].Version == state.Version.ValueInt64() {
			pv := &versions[i]
			state.ID = types.StringValue(fmt.Sprintf("%s/%d", pv.PolicyID, pv.Version))
			state.DefinitionJSON = types.StringValue(normalizeJSON(pv.Definition))
			state.State = types.StringValue(pv.State)
			state.DefinitionHash = types.StringValue(pv.DefinitionHash)
			state.CreatedAt = types.StringValue(pv.CreatedAt)
			state.SubmittedAt = stringValueOrNull(pv.SubmittedAt)
			state.FinalizedAt = stringValueOrNull(pv.FinalizedAt)
			resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
			return
		}
	}
	resp.Diagnostics.AddError(
		"Policy version not found",
		fmt.Sprintf("Policy %s has no version %d", state.PolicyID.ValueString(), state.Version.ValueInt64()),
	)
}

// ---------------- unbak_pipeline data source ----------------

var _ datasource.DataSource = &PipelineDataSource{}

type PipelineDataSource struct{ client *client.Client }

func NewPipelineDataSource() datasource.DataSource { return &PipelineDataSource{} }

func (d *PipelineDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_pipeline"
}

func (d *PipelineDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Reads a single unbak pipeline by ID (GET /api/pipelines/{id}).",
		Attributes: map[string]schema.Attribute{
			"id":                schema.StringAttribute{Required: true},
			"name":              schema.StringAttribute{Computed: true},
			"connection_id":     schema.StringAttribute{Computed: true},
			"sink_id":           schema.StringAttribute{Computed: true},
			"policy_id":         schema.StringAttribute{Computed: true},
			"policy_version":    schema.Int64Attribute{Computed: true},
			"target_mode":       schema.StringAttribute{Computed: true},
			"schedule_cron":     schema.StringAttribute{Computed: true},
			"schedule_timezone": schema.StringAttribute{Computed: true},
			"created_at":        schema.StringAttribute{Computed: true},
		},
	}
}

func (d *PipelineDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Data Source Configure Type", err.Error())
		return
	}
	d.client = c
}

func (d *PipelineDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var state pipelineResourceModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	pipe, err := d.client.GetPipeline(ctx, state.ID.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("Failed to read unbak_pipeline data source", err.Error())
		return
	}
	mapPipelineToModel(pipe, &state)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

// ---------------- unbak_key_ref data source ----------------

var _ datasource.DataSource = &KeyRefDataSource{}

type KeyRefDataSource struct{ client *client.Client }

type keyRefDataSourceModel struct {
	ID             types.String `tfsdk:"id"`
	Name           types.String `tfsdk:"name"`
	Purpose        types.String `tfsdk:"purpose"`
	KekID          types.String `tfsdk:"kek_id"`
	StorageBackend types.String `tfsdk:"storage_backend"`
	ExternalRef    types.String `tfsdk:"external_ref"`
	Algorithm      types.String `tfsdk:"algorithm"`
	Version        types.Int64  `tfsdk:"version"`
	CreatedAt      types.String `tfsdk:"created_at"`
}

func NewKeyRefDataSource() datasource.DataSource { return &KeyRefDataSource{} }

func (d *KeyRefDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_key_ref"
}

func (d *KeyRefDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Reads a single unbak key / secret reference metadata by ID (GET /api/keys/{id}).",
		Attributes: map[string]schema.Attribute{
			"id":              schema.StringAttribute{Required: true},
			"name":            schema.StringAttribute{Computed: true},
			"purpose":         schema.StringAttribute{Computed: true},
			"kek_id":          schema.StringAttribute{Computed: true},
			"storage_backend": schema.StringAttribute{Computed: true},
			"external_ref":    schema.StringAttribute{Computed: true},
			"algorithm":       schema.StringAttribute{Computed: true},
			"version":         schema.Int64Attribute{Computed: true},
			"created_at":      schema.StringAttribute{Computed: true},
		},
	}
}

func (d *KeyRefDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Data Source Configure Type", err.Error())
		return
	}
	d.client = c
}

func (d *KeyRefDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var state keyRefDataSourceModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	k, err := d.client.GetKey(ctx, state.ID.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("Failed to read unbak_key_ref data source", err.Error())
		return
	}
	state.ID = types.StringValue(k.ID)
	state.Name = types.StringValue(k.Name)
	state.Purpose = types.StringValue(k.Purpose)
	state.KekID = types.StringValue(k.KekID)
	state.StorageBackend = types.StringValue(k.StorageBackend)
	state.ExternalRef = stringValueOrNull(k.ExternalRef)
	state.Algorithm = types.StringValue(k.Algorithm)
	state.Version = types.Int64Value(k.Version)
	state.CreatedAt = types.StringValue(k.CreatedAt)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

// ---------------- unbak_notification_channel data source ----------------

var _ datasource.DataSource = &NotificationChannelDataSource{}

type NotificationChannelDataSource struct{ client *client.Client }

func NewNotificationChannelDataSource() datasource.DataSource {
	return &NotificationChannelDataSource{}
}

func (d *NotificationChannelDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_notification_channel"
}

func (d *NotificationChannelDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Reads a single unbak notification channel by ID (GET /api/notifications/channels/{id}).",
		Attributes: map[string]schema.Attribute{
			"id":           schema.StringAttribute{Required: true},
			"name":         schema.StringAttribute{Computed: true},
			"kind":         schema.StringAttribute{Computed: true},
			"url":          schema.StringAttribute{Computed: true, Sensitive: true},
			"recipients":   schema.ListAttribute{ElementType: types.StringType, Computed: true},
			"events":       schema.ListAttribute{ElementType: types.StringType, Computed: true},
			"pipeline_ids": schema.ListAttribute{ElementType: types.StringType, Computed: true},
			"environments": schema.ListAttribute{ElementType: types.StringType, Computed: true},
			"enabled":      schema.BoolAttribute{Computed: true},
			"secret_id":    schema.StringAttribute{Computed: true},
			"created_at":   schema.StringAttribute{Computed: true},
		},
	}
}

func (d *NotificationChannelDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Data Source Configure Type", err.Error())
		return
	}
	d.client = c
}

func (d *NotificationChannelDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var state notificationChannelResourceModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	ch, err := d.client.GetNotificationChannel(ctx, state.ID.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("Failed to read unbak_notification_channel data source", err.Error())
		return
	}
	resp.Diagnostics.Append(mapNotificationChannelToModel(ctx, ch, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}
