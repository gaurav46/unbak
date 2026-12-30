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
	_ resource.Resource                = &KeyRefResource{}
	_ resource.ResourceWithImportState = &KeyRefResource{}
)

type KeyRefResource struct {
	client *client.Client
}

type keyRefResourceModel struct {
	ID             types.String `tfsdk:"id"`
	Name           types.String `tfsdk:"name"`
	Purpose        types.String `tfsdk:"purpose"`
	KekID          types.String `tfsdk:"kek_id"`
	StorageBackend types.String `tfsdk:"storage_backend"`
	ExternalRef    types.String `tfsdk:"external_ref"`
	CiphertextHex  types.String `tfsdk:"ciphertext_hex"`
	WrappedDekHex  types.String `tfsdk:"wrapped_dek_hex"`
	UpdateReason   types.String `tfsdk:"update_reason"`
	Algorithm      types.String `tfsdk:"algorithm"`
	Version        types.Int64  `tfsdk:"version"`
	CreatedAt      types.String `tfsdk:"created_at"`
}

func NewKeyRefResource() resource.Resource {
	return &KeyRefResource{}
}

func (r *KeyRefResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_key_ref"
}

func (r *KeyRefResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Manages an unbak key / secret reference (POST/GET/PATCH/DELETE /api/keys).",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"name": schema.StringAttribute{
				Required: true,
			},
			"purpose": schema.StringAttribute{
				Description:   "Key purpose (e.g. connection_credential, sink_credential, pseudonymization_key).",
				Required:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()},
			},
			"kek_id": schema.StringAttribute{
				Optional: true,
				Computed: true,
			},
			"storage_backend": schema.StringAttribute{
				Optional: true,
				Computed: true,
			},
			"external_ref": schema.StringAttribute{
				Description: "External secret reference pointer (required for external storage backends; clearing requires replacing the key reference).",
				Optional:    true,
				PlanModifiers: []planmodifier.String{
					stringplanmodifier.RequiresReplaceIf(
						func(_ context.Context, req planmodifier.StringRequest, resp *stringplanmodifier.RequiresReplaceIfFuncResponse) {
							if !req.StateValue.IsNull() && req.PlanValue.IsNull() {
								resp.RequiresReplace = true
							}
						},
						"Clearing external_ref requires replacing the key reference.",
						"Clearing external_ref requires replacing the key reference.",
					),
				},
			},
			"ciphertext_hex": schema.StringAttribute{
				Description: "Write-only hex-encoded ciphertext material (never returned by the server and never stored in terraform.tfstate; requires Terraform 1.11+).",
				Optional:    true,
				Sensitive:   true,
				WriteOnly:   true,
			},
			"wrapped_dek_hex": schema.StringAttribute{
				Description: "Write-only hex-encoded wrapped DEK material (never returned by the server and never stored in terraform.tfstate; requires Terraform 1.11+).",
				Optional:    true,
				Sensitive:   true,
				WriteOnly:   true,
			},
			"update_reason": schema.StringAttribute{
				Description: "Audit reason supplied on PATCH /api/keys/{id}.",
				Optional:    true,
				Computed:    true,
				Default:     stringdefault.StaticString("Updated via Terraform"),
			},
			"algorithm": schema.StringAttribute{
				Computed: true,
			},
			"version": schema.Int64Attribute{
				Computed: true,
			},
			"created_at": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
		},
	}
}

func (r *KeyRefResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	c, err := extractClient(req.ProviderData)
	if err != nil {
		resp.Diagnostics.AddError("Unexpected Resource Configure Type", err.Error())
		return
	}
	r.client = c
}

func (r *KeyRefResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan keyRefResourceModel
	var config keyRefResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.Config.Get(ctx, &config)...)
	if resp.Diagnostics.HasError() {
		return
	}

	createReq := client.CreateSecretRequest{
		Name:          plan.Name.ValueString(),
		Purpose:       plan.Purpose.ValueString(),
		KekID:         optionalStringPointer(plan.KekID),
		ExternalRef:   optionalStringPointer(plan.ExternalRef),
		CiphertextHex: optionalStringPointer(config.CiphertextHex),
		WrappedDekHex: optionalStringPointer(config.WrappedDekHex),
	}
	if !plan.StorageBackend.IsNull() && !plan.StorageBackend.IsUnknown() {
		createReq.StorageBackend = plan.StorageBackend.ValueString()
	}

	created, err := r.client.CreateKey(ctx, createReq)
	if err != nil {
		resp.Diagnostics.AddError("Failed to create unbak_key_ref", err.Error())
		return
	}

	mapKeyRefToModel(created, &plan)
	plan.CiphertextHex = types.StringNull()
	plan.WrappedDekHex = types.StringNull()
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *KeyRefResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state keyRefResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	key, err := r.client.GetKey(ctx, state.ID.ValueString())
	if err != nil {
		if isNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		resp.Diagnostics.AddError("Failed to read unbak_key_ref", err.Error())
		return
	}

	mapKeyRefToModel(key, &state)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *KeyRefResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan keyRefResourceModel
	var state keyRefResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	name := plan.Name.ValueString()
	reason := plan.UpdateReason.ValueString()
	if reason == "" {
		reason = "Updated via Terraform"
	}

	updated, err := r.client.UpdateKey(ctx, plan.ID.ValueString(), client.UpdateSecretRequest{
		Name:           &name,
		KekID:          optionalStringPointer(plan.KekID),
		StorageBackend: optionalStringPointer(plan.StorageBackend),
		ExternalRef:    nullableStringPatch(plan.ExternalRef, state.ExternalRef),
		Reason:         reason,
	})
	if err != nil {
		resp.Diagnostics.AddError("Failed to update unbak_key_ref", err.Error())
		return
	}

	mapKeyRefToModel(updated, &plan)
	plan.CiphertextHex = types.StringNull()
	plan.WrappedDekHex = types.StringNull()
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *KeyRefResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state keyRefResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}

	if err := r.client.DeleteKey(ctx, state.ID.ValueString()); err != nil && !isNotFound(err) {
		resp.Diagnostics.AddError("Failed to delete unbak_key_ref", err.Error())
	}
}

func (r *KeyRefResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}

func mapKeyRefToModel(k *client.SecretRef, m *keyRefResourceModel) {
	m.ID = types.StringValue(k.ID)
	m.Name = types.StringValue(k.Name)
	m.Purpose = types.StringValue(k.Purpose)
	m.KekID = types.StringValue(k.KekID)
	m.StorageBackend = types.StringValue(k.StorageBackend)
	m.ExternalRef = stringValueOrNull(k.ExternalRef)
	m.Algorithm = types.StringValue(k.Algorithm)
	m.Version = types.Int64Value(k.Version)
	m.CreatedAt = types.StringValue(k.CreatedAt)
	if m.UpdateReason.IsNull() || m.UpdateReason.IsUnknown() {
		m.UpdateReason = types.StringValue("Updated via Terraform")
	}
}
