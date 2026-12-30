package provider

import (
	"context"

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
	_ resource.Resource                = &PolicyResource{}
	_ resource.ResourceWithImportState = &PolicyResource{}
)

type PolicyResource struct {
	client *client.Client
}

type policyResourceModel struct {
	ID                    types.String `tfsdk:"id"`
	Name                  types.String `tfsdk:"name"`
	Description           types.String `tfsdk:"description"`
	ConnectionID          types.String `tfsdk:"connection_id"`
	SinkID                types.String `tfsdk:"sink_id"`
	Environment           types.String `tfsdk:"environment"`
	TargetMode            types.String `tfsdk:"target_mode"`
	LatestVersion         types.Int64  `tfsdk:"latest_version"`
	LatestVersionState    types.String `tfsdk:"latest_version_state"`
	LatestApprovedVersion types.Int64  `tfsdk:"latest_approved_version"`
	CreatedAt             types.String `tfsdk:"created_at"`
}

func NewPolicyResource() resource.Resource {
	return &PolicyResource{}
}

func (r *PolicyResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_policy"
}

func (r *PolicyResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Manages an unbak governance policy header (POST/GET/PATCH /api/policies; Delete soft-archives).",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"name": schema.StringAttribute{
				Required: true,
			},
			"description": schema.StringAttribute{
				Optional: true,
				Computed: true,
				Default:  stringdefault.StaticString(""),
			},
			"connection_id": schema.StringAttribute{
				Required: true,
			},
			"sink_id": schema.StringAttribute{
				Required: true,
			},
			"environment": schema.StringAttribute{
				Required: true,
			},
			"target_mode": schema.StringAttribute{
				Required: true,
			},
			"latest_version": schema.Int64Attribute{
				Computed: true,
			},
			"latest_version_state": schema.StringAttribute{
				Computed: true,
			},
			"latest_approved_version": schema.Int64Attribute{
				Computed: true,
			},
			"created_at": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
		},
	}
}

func (r *PolicyResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Resource Configure Type", err.Error())
		return
	}
	r.client = c
}

func (r *PolicyResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan policyResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}

	created, err := r.client.CreatePolicy(ctx, client.CreatePolicyRequest{
		Name:         plan.Name.ValueString(),
		Description:  plan.Description.ValueString(),
		ConnectionID: plan.ConnectionID.ValueString(),
		SinkID:       plan.SinkID.ValueString(),
		Environment:  plan.Environment.ValueString(),
		TargetMode:   plan.TargetMode.ValueString(),
	})
	if err != nil {
		resp.Diagnostics.AddError("Failed to create unbak_policy", err.Error())
		return
	}

	mapPolicyToModel(created, &plan)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *PolicyResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state policyResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	pol, err := r.client.GetPolicy(ctx, state.ID.ValueString())
	if err != nil {
		if isNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		resp.Diagnostics.AddError("Failed to read unbak_policy", err.Error())
		return
	}
	if pol.ArchivedAt != nil && *pol.ArchivedAt != "" {
		resp.State.RemoveResource(ctx)
		return
	}

	mapPolicyToModel(pol, &state)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *PolicyResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan policyResourceModel
	var state policyResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	name := plan.Name.ValueString()
	desc := plan.Description.ValueString()
	patchReq := client.UpdatePolicyRequest{
		Name:        &name,
		Description: &desc,
	}
	if !plan.ConnectionID.Equal(state.ConnectionID) {
		v := plan.ConnectionID.ValueString()
		patchReq.ConnectionID = &v
	}
	if !plan.SinkID.Equal(state.SinkID) {
		v := plan.SinkID.ValueString()
		patchReq.SinkID = &v
	}
	if !plan.Environment.Equal(state.Environment) {
		v := plan.Environment.ValueString()
		patchReq.Environment = &v
	}
	if !plan.TargetMode.Equal(state.TargetMode) {
		v := plan.TargetMode.ValueString()
		patchReq.TargetMode = &v
	}

	updated, err := r.client.UpdatePolicy(ctx, plan.ID.ValueString(), patchReq)
	if err != nil {
		resp.Diagnostics.AddError("Failed to update unbak_policy", err.Error())
		return
	}

	mapPolicyToModel(updated, &plan)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *PolicyResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state policyResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	if _, err := r.client.ArchivePolicy(ctx, state.ID.ValueString()); err != nil && !isNotFound(err) {
		resp.Diagnostics.AddError("Failed to archive unbak_policy", err.Error())
	}
}

func (r *PolicyResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}

func mapPolicyToModel(p *client.Policy, m *policyResourceModel) {
	m.ID = types.StringValue(p.ID)
	m.Name = types.StringValue(p.Name)
	m.Description = types.StringValue(p.Description)
	m.ConnectionID = types.StringValue(p.ConnectionID)
	m.SinkID = types.StringValue(p.SinkID)
	m.Environment = types.StringValue(p.Environment)
	m.TargetMode = types.StringValue(p.TargetMode)
	m.LatestVersion = types.Int64Value(p.LatestVersion)
	m.LatestVersionState = stringValueOrNull(p.LatestVersionState)
	if p.LatestApprovedVersion != nil {
		m.LatestApprovedVersion = types.Int64Value(*p.LatestApprovedVersion)
	} else {
		m.LatestApprovedVersion = types.Int64Null()
	}
	m.CreatedAt = types.StringValue(p.CreatedAt)
}
