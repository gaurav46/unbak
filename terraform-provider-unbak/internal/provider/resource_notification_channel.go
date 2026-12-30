package provider

import (
	"context"

	"github.com/gaurav46/unbak/terraform-provider-unbak/internal/client"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

var (
	_ resource.Resource                = &NotificationChannelResource{}
	_ resource.ResourceWithImportState = &NotificationChannelResource{}
)

type NotificationChannelResource struct {
	client *client.Client
}

type notificationChannelResourceModel struct {
	ID           types.String `tfsdk:"id"`
	Name         types.String `tfsdk:"name"`
	Kind         types.String `tfsdk:"kind"`
	URL          types.String `tfsdk:"url"`
	Recipients   types.List   `tfsdk:"recipients"`
	Events       types.List   `tfsdk:"events"`
	PipelineIDs  types.List   `tfsdk:"pipeline_ids"`
	Environments types.List   `tfsdk:"environments"`
	Enabled      types.Bool   `tfsdk:"enabled"`
	SecretID     types.String `tfsdk:"secret_id"`
	CreatedAt    types.String `tfsdk:"created_at"`
}

func NewNotificationChannelResource() resource.Resource {
	return &NotificationChannelResource{}
}

func (r *NotificationChannelResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_notification_channel"
}

func (r *NotificationChannelResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Manages an unbak notification channel (POST/GET/PATCH/DELETE /api/notifications/channels).",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"name": schema.StringAttribute{
				Required: true,
			},
			"kind": schema.StringAttribute{
				Description: "Notification channel kind (generic_webhook, slack_webhook, email).",
				Required:    true,
			},
			"url": schema.StringAttribute{
				Description: "Webhook or destination URL (marked sensitive to redact plan/apply output; note that Terraform still persists Sensitive attributes in plaintext in terraform.tfstate — use an encrypted remote state backend).",
				Optional:    true,
				Computed:    true,
				Sensitive:   true,
				Default:     stringdefault.StaticString(""),
			},
			"recipients": schema.ListAttribute{
				ElementType: types.StringType,
				Optional:    true,
			},
			"events": schema.ListAttribute{
				Description: "Subscribed realtime event kinds (e.g. run_failed, schema_drift_detected).",
				ElementType: types.StringType,
				Required:    true,
			},
			"pipeline_ids": schema.ListAttribute{
				ElementType: types.StringType,
				Optional:    true,
			},
			"environments": schema.ListAttribute{
				ElementType: types.StringType,
				Optional:    true,
			},
			"enabled": schema.BoolAttribute{
				Optional: true,
				Computed: true,
				Default:  booldefault.StaticBool(true),
			},
			"secret_id": schema.StringAttribute{
				Optional: true,
			},
			"created_at": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
		},
	}
}

func (r *NotificationChannelResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Resource Configure Type", err.Error())
		return
	}
	r.client = c
}

func (r *NotificationChannelResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan notificationChannelResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}

	events, d := listToStrings(ctx, plan.Events)
	resp.Diagnostics.Append(d...)
	recipients, d := listToStrings(ctx, plan.Recipients)
	resp.Diagnostics.Append(d...)
	pipelineIDs, d := listToStrings(ctx, plan.PipelineIDs)
	resp.Diagnostics.Append(d...)
	envs, d := listToStrings(ctx, plan.Environments)
	resp.Diagnostics.Append(d...)
	if resp.Diagnostics.HasError() {
		return
	}

	created, err := r.client.CreateNotificationChannel(ctx, client.CreateNotificationChannelRequest{
		Name:         plan.Name.ValueString(),
		Kind:         plan.Kind.ValueString(),
		URL:          plan.URL.ValueString(),
		Recipients:   recipients,
		Events:       events,
		PipelineIDs:  pipelineIDs,
		Environments: envs,
		Enabled:      plan.Enabled.ValueBool(),
		SecretID:     optionalStringPointer(plan.SecretID),
	})
	if err != nil {
		resp.Diagnostics.AddError("Failed to create unbak_notification_channel", err.Error())
		return
	}

	resp.Diagnostics.Append(mapNotificationChannelToModel(ctx, created, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *NotificationChannelResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state notificationChannelResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	ch, err := r.client.GetNotificationChannel(ctx, state.ID.ValueString())
	if err != nil {
		if isNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		resp.Diagnostics.AddError("Failed to read unbak_notification_channel", err.Error())
		return
	}

	resp.Diagnostics.Append(mapNotificationChannelToModel(ctx, ch, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *NotificationChannelResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan notificationChannelResourceModel
	var state notificationChannelResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	events, d := listToStrings(ctx, plan.Events)
	resp.Diagnostics.Append(d...)
	recipients, d := listToStrings(ctx, plan.Recipients)
	resp.Diagnostics.Append(d...)
	pipelineIDs, d := listToStrings(ctx, plan.PipelineIDs)
	resp.Diagnostics.Append(d...)
	envs, d := listToStrings(ctx, plan.Environments)
	resp.Diagnostics.Append(d...)
	if resp.Diagnostics.HasError() {
		return
	}

	name := plan.Name.ValueString()
	kind := plan.Kind.ValueString()
	urlVal := plan.URL.ValueString()
	enabled := plan.Enabled.ValueBool()

	updated, err := r.client.UpdateNotificationChannel(ctx, plan.ID.ValueString(), client.UpdateNotificationChannelRequest{
		Name:         &name,
		Kind:         &kind,
		URL:          &urlVal,
		Recipients:   recipients,
		Events:       events,
		PipelineIDs:  pipelineIDs,
		Environments: envs,
		Enabled:      &enabled,
		SecretID:     nullableStringPatch(plan.SecretID, state.SecretID),
	})
	if err != nil {
		resp.Diagnostics.AddError("Failed to update unbak_notification_channel", err.Error())
		return
	}

	resp.Diagnostics.Append(mapNotificationChannelToModel(ctx, updated, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *NotificationChannelResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state notificationChannelResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	if err := r.client.DeleteNotificationChannel(ctx, state.ID.ValueString()); err != nil && !isNotFound(err) {
		resp.Diagnostics.AddError("Failed to delete unbak_notification_channel", err.Error())
	}
}

func (r *NotificationChannelResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}

func listToStrings(ctx context.Context, list types.List) ([]string, diag.Diagnostics) {
	if list.IsNull() || list.IsUnknown() {
		return nil, nil
	}
	var out []string
	diags := list.ElementsAs(ctx, &out, false)
	return out, diags
}

func stringsToList(ctx context.Context, values []string, current types.List) (types.List, diag.Diagnostics) {
	if len(values) == 0 && (current.IsNull() || current.IsUnknown()) {
		return types.ListNull(types.StringType), nil
	}
	if values == nil {
		values = []string{}
	}
	return types.ListValueFrom(ctx, types.StringType, values)
}

func mapNotificationChannelToModel(ctx context.Context, ch *client.NotificationChannel, m *notificationChannelResourceModel) diag.Diagnostics {
	var diags diag.Diagnostics
	m.ID = types.StringValue(ch.ID)
	m.Name = types.StringValue(ch.Name)
	m.Kind = types.StringValue(ch.Kind)
	m.URL = types.StringValue(ch.URL)
	m.Enabled = types.BoolValue(ch.Enabled)
	m.SecretID = stringValueOrNull(ch.SecretID)
	m.CreatedAt = types.StringValue(ch.CreatedAt)

	events, d := stringsToList(ctx, ch.Events, m.Events)
	diags.Append(d...)
	m.Events = events

	recipients, d := stringsToList(ctx, ch.Recipients, m.Recipients)
	diags.Append(d...)
	m.Recipients = recipients

	pipelineIDs, d := stringsToList(ctx, ch.PipelineIDs, m.PipelineIDs)
	diags.Append(d...)
	m.PipelineIDs = pipelineIDs

	envs, d := stringsToList(ctx, ch.Environments, m.Environments)
	diags.Append(d...)
	m.Environments = envs

	return diags
}
