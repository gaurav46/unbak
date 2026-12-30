package provider

import (
	"context"
	"encoding/json"

	"github.com/gaurav46/unbak/terraform-provider-unbak/internal/client"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

var (
	_ resource.Resource                = &ConnectionResource{}
	_ resource.ResourceWithImportState = &ConnectionResource{}
)

type ConnectionResource struct {
	client *client.Client
}

type connectionResourceModel struct {
	ID                types.String `tfsdk:"id"`
	Name              types.String `tfsdk:"name"`
	Kind              types.String `tfsdk:"kind"`
	ConfigJSON        types.String `tfsdk:"config_json"`
	SecretID          types.String `tfsdk:"secret_id"`
	SSHTunnelSecretID types.String `tfsdk:"ssh_tunnel_secret_id"`
	CreatedAt         types.String `tfsdk:"created_at"`
}

func NewConnectionResource() resource.Resource {
	return &ConnectionResource{}
}

func (r *ConnectionResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_connection"
}

func (r *ConnectionResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Manages an unbak source connection (POST/GET/PATCH/DELETE /api/connections).",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"name": schema.StringAttribute{
				Required: true,
			},
			"kind": schema.StringAttribute{
				Required: true,
			},
			"config_json": schema.StringAttribute{
				Optional: true,
				Computed: true,
				Default:  stringdefault.StaticString("{}"),
			},
			"secret_id": schema.StringAttribute{
				Optional: true,
			},
			"ssh_tunnel_secret_id": schema.StringAttribute{
				Optional: true,
			},
			"created_at": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
		},
	}
}

func (r *ConnectionResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Resource Configure Type", err.Error())
		return
	}
	r.client = c
}

func (r *ConnectionResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan connectionResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}

	cfgRaw := json.RawMessage(plan.ConfigJSON.ValueString())
	if !json.Valid(cfgRaw) {
		resp.Diagnostics.AddError("Invalid config_json", "config_json must be a valid JSON object")
		return
	}

	created, err := r.client.CreateConnection(ctx, client.CreateConnectionRequest{
		Name:              plan.Name.ValueString(),
		Kind:              plan.Kind.ValueString(),
		Config:            cfgRaw,
		SecretID:          optionalStringPointer(plan.SecretID),
		SSHTunnelSecretID: optionalStringPointer(plan.SSHTunnelSecretID),
	})
	if err != nil {
		resp.Diagnostics.AddError("Failed to create unbak_connection", err.Error())
		return
	}

	mapConnectionToModel(created, &plan)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *ConnectionResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state connectionResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	conn, err := r.client.GetConnection(ctx, state.ID.ValueString())
	if err != nil {
		if isNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		resp.Diagnostics.AddError("Failed to read unbak_connection", err.Error())
		return
	}

	mapConnectionToModel(conn, &state)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *ConnectionResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan connectionResourceModel
	var state connectionResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	cfgRaw := json.RawMessage(plan.ConfigJSON.ValueString())
	if !json.Valid(cfgRaw) {
		resp.Diagnostics.AddError("Invalid config_json", "config_json must be a valid JSON object")
		return
	}

	name := plan.Name.ValueString()
	kind := plan.Kind.ValueString()
	updated, err := r.client.UpdateConnection(ctx, plan.ID.ValueString(), client.UpdateConnectionRequest{
		Name:              &name,
		Kind:              &kind,
		Config:            &cfgRaw,
		SecretID:          nullableStringPatch(plan.SecretID, state.SecretID),
		SSHTunnelSecretID: nullableStringPatch(plan.SSHTunnelSecretID, state.SSHTunnelSecretID),
	})
	if err != nil {
		resp.Diagnostics.AddError("Failed to update unbak_connection", err.Error())
		return
	}

	mapConnectionToModel(updated, &plan)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *ConnectionResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state connectionResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	if err := r.client.DeleteConnection(ctx, state.ID.ValueString()); err != nil && !isNotFound(err) {
		resp.Diagnostics.AddError("Failed to delete unbak_connection", err.Error())
	}
}

func (r *ConnectionResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}

func mapConnectionToModel(c *client.Connection, m *connectionResourceModel) {
	m.ID = types.StringValue(c.ID)
	m.Name = types.StringValue(c.Name)
	m.Kind = types.StringValue(c.Kind)
	m.ConfigJSON = types.StringValue(normalizeJSON(c.Config))
	m.SecretID = stringValueOrNull(c.SecretID)
	m.SSHTunnelSecretID = stringValueOrNull(c.SSHTunnelSecretID)
	m.CreatedAt = types.StringValue(c.CreatedAt)
}
