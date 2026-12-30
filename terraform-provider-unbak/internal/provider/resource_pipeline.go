package provider

import (
	"context"

	"github.com/gaurav46/unbak/terraform-provider-unbak/internal/client"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

var (
	_ resource.Resource                = &PipelineResource{}
	_ resource.ResourceWithImportState = &PipelineResource{}
)

type PipelineResource struct {
	client *client.Client
}

type pipelineResourceModel struct {
	ID               types.String `tfsdk:"id"`
	Name             types.String `tfsdk:"name"`
	ConnectionID     types.String `tfsdk:"connection_id"`
	SinkID           types.String `tfsdk:"sink_id"`
	PolicyID         types.String `tfsdk:"policy_id"`
	PolicyVersion    types.Int64  `tfsdk:"policy_version"`
	TargetMode       types.String `tfsdk:"target_mode"`
	ScheduleCron     types.String `tfsdk:"schedule_cron"`
	ScheduleTimezone types.String `tfsdk:"schedule_timezone"`
	CreatedAt        types.String `tfsdk:"created_at"`
}

func NewPipelineResource() resource.Resource {
	return &PipelineResource{}
}

func (r *PipelineResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_pipeline"
}

func (r *PipelineResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Manages an unbak anonymization pipeline (POST/GET/PATCH/DELETE /api/pipelines).",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"name": schema.StringAttribute{
				Required: true,
			},
			"connection_id": schema.StringAttribute{
				Required: true,
			},
			"sink_id": schema.StringAttribute{
				Required: true,
			},
			"policy_id": schema.StringAttribute{
				Required: true,
			},
			"policy_version": schema.Int64Attribute{
				Description: "Approved policy version number bound to this pipeline.",
				Required:    true,
			},
			"target_mode": schema.StringAttribute{
				Required: true,
			},
			"schedule_cron": schema.StringAttribute{
				Optional: true,
			},
			"schedule_timezone": schema.StringAttribute{
				Optional: true,
			},
			"created_at": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
		},
	}
}

func (r *PipelineResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Resource Configure Type", err.Error())
		return
	}
	r.client = c
}

func (r *PipelineResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan pipelineResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}

	created, err := r.client.CreatePipeline(ctx, client.CreatePipelineRequest{
		Name:             plan.Name.ValueString(),
		ConnectionID:     plan.ConnectionID.ValueString(),
		SinkID:           plan.SinkID.ValueString(),
		PolicyID:         plan.PolicyID.ValueString(),
		PolicyVersion:    plan.PolicyVersion.ValueInt64(),
		TargetMode:       plan.TargetMode.ValueString(),
		ScheduleCron:     optionalStringPointer(plan.ScheduleCron),
		ScheduleTimezone: optionalStringPointer(plan.ScheduleTimezone),
	})
	if err != nil {
		resp.Diagnostics.AddError("Failed to create unbak_pipeline", err.Error())
		return
	}

	mapPipelineToModel(created, &plan)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *PipelineResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state pipelineResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	pipe, err := r.client.GetPipeline(ctx, state.ID.ValueString())
	if err != nil {
		if isNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		resp.Diagnostics.AddError("Failed to read unbak_pipeline", err.Error())
		return
	}

	mapPipelineToModel(pipe, &state)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *PipelineResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan pipelineResourceModel
	var state pipelineResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	name := plan.Name.ValueString()
	connID := plan.ConnectionID.ValueString()
	sinkID := plan.SinkID.ValueString()
	policyID := plan.PolicyID.ValueString()
	policyVer := plan.PolicyVersion.ValueInt64()
	targetMode := plan.TargetMode.ValueString()

	patchReq := client.UpdatePipelineRequest{
		Name:             &name,
		ConnectionID:     &connID,
		SinkID:           &sinkID,
		PolicyID:         &policyID,
		PolicyVersion:    &policyVer,
		TargetMode:       &targetMode,
		ScheduleCron:     nullableStringPatch(plan.ScheduleCron, state.ScheduleCron),
		ScheduleTimezone: nullableStringPatch(plan.ScheduleTimezone, state.ScheduleTimezone),
	}

	updated, err := r.client.UpdatePipeline(ctx, plan.ID.ValueString(), patchReq)
	if err != nil {
		resp.Diagnostics.AddError("Failed to update unbak_pipeline", err.Error())
		return
	}

	mapPipelineToModel(updated, &plan)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *PipelineResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state pipelineResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	if err := r.client.DeletePipeline(ctx, state.ID.ValueString()); err != nil && !isNotFound(err) {
		resp.Diagnostics.AddError("Failed to delete unbak_pipeline", err.Error())
	}
}

func (r *PipelineResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}

func mapPipelineToModel(p *client.Pipeline, m *pipelineResourceModel) {
	m.ID = types.StringValue(p.ID)
	m.Name = types.StringValue(p.Name)
	m.ConnectionID = types.StringValue(p.ConnectionID)
	m.SinkID = types.StringValue(p.SinkID)
	m.PolicyID = types.StringValue(p.PolicyID)
	m.PolicyVersion = types.Int64Value(p.PolicyVersion)
	m.TargetMode = types.StringValue(p.TargetMode)
	m.ScheduleCron = stringValueOrNull(p.ScheduleCron)
	m.ScheduleTimezone = stringValueOrNull(p.ScheduleTimezone)
	m.CreatedAt = types.StringValue(p.CreatedAt)
}
