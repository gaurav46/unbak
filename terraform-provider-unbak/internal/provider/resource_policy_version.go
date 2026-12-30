package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/gaurav46/unbak/terraform-provider-unbak/internal/client"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

var (
	_ resource.Resource                = &PolicyVersionResource{}
	_ resource.ResourceWithImportState = &PolicyVersionResource{}
)

type PolicyVersionResource struct {
	client *client.Client
}

type policyVersionResourceModel struct {
	ID              types.String `tfsdk:"id"`
	PolicyID        types.String `tfsdk:"policy_id"`
	Version         types.Int64  `tfsdk:"version"`
	DefinitionJSON  types.String `tfsdk:"definition_json"`
	SubmitForReview types.Bool   `tfsdk:"submit_for_review"`
	State           types.String `tfsdk:"state"`
	DefinitionHash  types.String `tfsdk:"definition_hash"`
	CreatedAt       types.String `tfsdk:"created_at"`
	SubmittedAt     types.String `tfsdk:"submitted_at"`
	FinalizedAt     types.String `tfsdk:"finalized_at"`
}

func NewPolicyVersionResource() resource.Resource {
	return &PolicyVersionResource{}
}

func (r *PolicyVersionResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_policy_version"
}

func (r *PolicyVersionResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Manages an immutable unbak policy version (draft creation and optional submission for four-eyes review; never self-approves).",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Description:   "Composite identifier `<policy_id>/<version>`.",
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"policy_id": schema.StringAttribute{
				Description:   "UUID of the parent unbak_policy.",
				Required:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()},
			},
			"version": schema.Int64Attribute{
				Description:   "Monotonically increasing policy version number assigned by unbak-server.",
				Computed:      true,
				PlanModifiers: []planmodifier.Int64{int64planmodifier.UseStateForUnknown()},
			},
			"definition_json": schema.StringAttribute{
				Description:   "JSON-encoded PolicyDefinition document.",
				Required:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()},
			},
			"submit_for_review": schema.BoolAttribute{
				Description:   "One-way write intent: when true, submits a draft version into `in_review` for four-eyes approval by a distinct approver. Changing from true to false forces replacement.",
				Optional:      true,
				Computed:      true,
				Default:       booldefault.StaticBool(false),
				PlanModifiers: []planmodifier.Bool{requiresReplaceOnTrueToFalse{}},
			},
			"state": schema.StringAttribute{
				Description: "Server-enforced lifecycle state (draft, in_review, approved, rejected, superseded).",
				Computed:    true,
			},
			"definition_hash": schema.StringAttribute{
				Description:   "Server-computed SHA-256 hash of the canonical policy definition.",
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"created_at": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"submitted_at": schema.StringAttribute{
				Computed: true,
			},
			"finalized_at": schema.StringAttribute{
				Computed: true,
			},
		},
	}
}

func (r *PolicyVersionResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Resource Configure Type", err.Error())
		return
	}
	r.client = c
}

func (r *PolicyVersionResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan policyVersionResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}

	rawDef := json.RawMessage(plan.DefinitionJSON.ValueString())
	if !json.Valid(rawDef) {
		resp.Diagnostics.AddAttributeError(path.Root("definition_json"), "Invalid JSON", "definition_json must be valid JSON.")
		return
	}

	created, err := r.client.CreatePolicyVersion(ctx, plan.PolicyID.ValueString(), client.CreatePolicyVersionRequest{
		Definition: rawDef,
	})
	if err != nil {
		resp.Diagnostics.AddError("Failed to create unbak_policy_version", err.Error())
		return
	}

	if plan.SubmitForReview.ValueBool() {
		submitted, err := r.client.SubmitPolicyVersion(ctx, created.PolicyID, created.Version)
		if err != nil {
			resp.Diagnostics.AddError("Failed to submit unbak_policy_version for review", err.Error())
			return
		}
		created = submitted
	}

	mapPolicyVersionToModel(created, &plan)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *PolicyVersionResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state policyVersionResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	versions, err := r.client.ListPolicyVersions(ctx, state.PolicyID.ValueString())
	if err != nil {
		if isNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		resp.Diagnostics.AddError("Failed to list policy versions", err.Error())
		return
	}

	var found *client.PolicyVersion
	for i := range versions {
		if versions[i].Version == state.Version.ValueInt64() {
			found = &versions[i]
			break
		}
	}
	if found == nil {
		resp.State.RemoveResource(ctx)
		return
	}

	mapPolicyVersionToModel(found, &state)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *PolicyVersionResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan policyVersionResourceModel
	var state policyVersionResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	if state.SubmitForReview.ValueBool() && !plan.SubmitForReview.ValueBool() {
		resp.Diagnostics.AddAttributeError(
			path.Root("submit_for_review"),
			"Cannot revert submitted policy version",
			"Policy version submission is one-way in unbak-server; replace the resource to create a new draft version.",
		)
		return
	}

	versions, err := r.client.ListPolicyVersions(ctx, state.PolicyID.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("Failed to refresh unbak_policy_version", err.Error())
		return
	}

	var current *client.PolicyVersion
	for i := range versions {
		if versions[i].Version == state.Version.ValueInt64() {
			current = &versions[i]
			break
		}
	}
	if current == nil {
		resp.Diagnostics.AddError("Policy version not found", fmt.Sprintf("policy %s version %d no longer exists", state.PolicyID.ValueString(), state.Version.ValueInt64()))
		return
	}

	if plan.SubmitForReview.ValueBool() && current.State == "draft" {
		submitted, err := r.client.SubmitPolicyVersion(ctx, state.PolicyID.ValueString(), state.Version.ValueInt64())
		if err != nil {
			resp.Diagnostics.AddError("Failed to submit unbak_policy_version for review", err.Error())
			return
		}
		current = submitted
	}

	mapPolicyVersionToModel(current, &plan)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *PolicyVersionResource) Delete(_ context.Context, _ resource.DeleteRequest, _ *resource.DeleteResponse) {
	// Policy versions are immutable audit records in unbak-server; destroying the
	// Terraform resource removes it from state without altering server history.
}

func (r *PolicyVersionResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	parts := strings.Split(req.ID, "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		resp.Diagnostics.AddError(
			"Invalid import ID",
			fmt.Sprintf("Expected `<policy_id>/<version>`, got %q", req.ID),
		)
		return
	}
	ver, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || ver <= 0 {
		resp.Diagnostics.AddError(
			"Invalid version in import ID",
			fmt.Sprintf("Version %q must be a positive integer", parts[1]),
		)
		return
	}
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), req.ID)...)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("policy_id"), parts[0])...)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("version"), ver)...)
}

func mapPolicyVersionToModel(pv *client.PolicyVersion, m *policyVersionResourceModel) {
	m.ID = types.StringValue(fmt.Sprintf("%s/%d", pv.PolicyID, pv.Version))
	m.PolicyID = types.StringValue(pv.PolicyID)
	m.Version = types.Int64Value(pv.Version)
	m.DefinitionJSON = types.StringValue(normalizeJSON(pv.Definition))
	// Preserve caller's write intent across Read/Update so external transitions
	// (e.g. draft -> in_review -> approved in the UI) do not conflict with
	// submit_for_review = false in HCL. Only infer from server state on import.
	if m.SubmitForReview.IsNull() || m.SubmitForReview.IsUnknown() {
		m.SubmitForReview = types.BoolValue(pv.State != "draft")
	}
	m.State = types.StringValue(pv.State)
	m.DefinitionHash = types.StringValue(pv.DefinitionHash)
	m.CreatedAt = types.StringValue(pv.CreatedAt)
	m.SubmittedAt = stringValueOrNull(pv.SubmittedAt)
	m.FinalizedAt = stringValueOrNull(pv.FinalizedAt)
}

type requiresReplaceOnTrueToFalse struct{}

func (m requiresReplaceOnTrueToFalse) Description(_ context.Context) string {
	return "Forces replacement when submit_for_review changes from true to false."
}

func (m requiresReplaceOnTrueToFalse) MarkdownDescription(_ context.Context) string {
	return "Forces replacement when `submit_for_review` changes from `true` to `false`."
}

func (m requiresReplaceOnTrueToFalse) PlanModifyBool(_ context.Context, req planmodifier.BoolRequest, resp *planmodifier.BoolResponse) {
	if req.StateValue.IsNull() || req.StateValue.IsUnknown() || req.PlanValue.IsNull() || req.PlanValue.IsUnknown() {
		return
	}
	if req.StateValue.ValueBool() && !req.PlanValue.ValueBool() {
		resp.RequiresReplace = true
	}
}
