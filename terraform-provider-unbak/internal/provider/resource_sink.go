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
	_ resource.Resource                = &SinkResource{}
	_ resource.ResourceWithImportState = &SinkResource{}
)

type SinkResource struct {
	client *client.Client
}

type sinkResourceModel struct {
	ID                types.String `tfsdk:"id"`
	Name              types.String `tfsdk:"name"`
	Kind              types.String `tfsdk:"kind"`
	ObjectStoreURL    types.String `tfsdk:"object_store_url"`
	ConfigJSON        types.String `tfsdk:"config_json"`
	SecretID          types.String `tfsdk:"secret_id"`
	SSHTunnelSecretID types.String `tfsdk:"ssh_tunnel_secret_id"`
	CreatedAt         types.String `tfsdk:"created_at"`
}

func NewSinkResource() resource.Resource {
	return &SinkResource{}
}

func (r *SinkResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_sink"
}

func (r *SinkResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Manages an unbak target sink (POST/GET/PATCH/DELETE /api/sinks).",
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
			"object_store_url": schema.StringAttribute{
				Optional: true,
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

func (r *SinkResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Resource Configure Type", err.Error())
		return
	}
	r.client = c
}

func (r *SinkResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan sinkResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}

	cfgRaw := json.RawMessage(plan.ConfigJSON.ValueString())
	if !json.Valid(cfgRaw) {
		resp.Diagnostics.AddError("Invalid config_json", "config_json must be a valid JSON object")
		return
	}

	created, err := r.client.CreateSink(ctx, client.CreateSinkRequest{
		Name:              plan.Name.ValueString(),
		Kind:              plan.Kind.ValueString(),
		ObjectStoreURL:    optionalStringPointer(plan.ObjectStoreURL),
		Config:            cfgRaw,
		SecretID:          optionalStringPointer(plan.SecretID),
		SSHTunnelSecretID: optionalStringPointer(plan.SSHTunnelSecretID),
	})
	if err != nil {
		resp.Diagnostics.AddError("Failed to create unbak_sink", err.Error())
		return
	}

	mapSinkToModel(created, &plan)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *SinkResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state sinkResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	s, err := r.client.GetSink(ctx, state.ID.ValueString())
	if err != nil {
		if isNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		resp.Diagnostics.AddError("Failed to read unbak_sink", err.Error())
		return
	}

	mapSinkToModel(s, &state)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *SinkResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan sinkResourceModel
	var state sinkResourceModel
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
	updated, err := r.client.UpdateSink(ctx, plan.ID.ValueString(), client.UpdateSinkRequest{
		Name:              &name,
		Kind:              &kind,
		ObjectStoreURL:    nullableStringPatch(plan.ObjectStoreURL, state.ObjectStoreURL),
		Config:            &cfgRaw,
		SecretID:          nullableStringPatch(plan.SecretID, state.SecretID),
		SSHTunnelSecretID: nullableStringPatch(plan.SSHTunnelSecretID, state.SSHTunnelSecretID),
	})
	if err != nil {
		resp.Diagnostics.AddError("Failed to update unbak_sink", err.Error())
		return
	}

	mapSinkToModel(updated, &plan)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *SinkResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state sinkResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	if err := r.client.DeleteSink(ctx, state.ID.ValueString()); err != nil && !isNotFound(err) {
		resp.Diagnostics.AddError("Failed to delete unbak_sink", err.Error())
	}
}

func (r *SinkResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}

func mapSinkToModel(s *client.Sink, m *sinkResourceModel) {
	m.ID = types.StringValue(s.ID)
	m.Name = types.StringValue(s.Name)
	m.Kind = types.StringValue(s.Kind)
	m.ObjectStoreURL = stringValueOrNull(s.ObjectStoreURL)
	m.ConfigJSON = types.StringValue(normalizeJSON(s.Config))
	m.SecretID = stringValueOrNull(s.SecretID)
	m.SSHTunnelSecretID = stringValueOrNull(s.SSHTunnelSecretID)
	m.CreatedAt = types.StringValue(s.CreatedAt)
}
