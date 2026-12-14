import type { components } from './generated/schema';

type Schemas = components['schemas'];

export type Role = Schemas['Role'];
export type UserProfile = Schemas['UserProfile'];
export type LoginRequest = Schemas['LoginRequest'];
export type LoginResponse = Schemas['LoginResponse'];
export type ErrorEnvelope = Schemas['ErrorEnvelope'];

export type Connection = Schemas['Connection'];
export type CreateConnectionRequest = Schemas['CreateConnectionRequest'];
export type UpdateConnectionRequest = Schemas['UpdateConnectionRequest'];
export type DeleteConnectionResponse = Schemas['DeleteConnectionResponse'];
export type TestConnectionRequest = Schemas['TestConnectionRequest'];
export type SinkRecord = Schemas['SinkRecord'];
export type CreateSinkRequest = Schemas['CreateSinkRequest'];
export type UpdateSinkRequest = Schemas['UpdateSinkRequest'];
export type DeleteSinkResponse = Schemas['DeleteSinkResponse'];
export type TestSinkRequest = Schemas['TestSinkRequest'];
export type ProbeStepStatus = Schemas['ProbeStepStatus'];
export type ProbeStepResult = Schemas['ProbeStepResult'];
export type ConnectionTestResponse = Schemas['ConnectionTestResponse'];
export type SourceSnapshot = Schemas['SourceSnapshot'];
export type DiscoveryJob = Schemas['DiscoveryJob'];
export type DiscoveryJobStatus = Schemas['DiscoveryJobStatus'];

export type CatalogResponse = Schemas['CatalogResponse'];
export type CatalogTable = Schemas['CatalogTableDto'];
export type CatalogColumn = Schemas['CatalogColumnDto'];
export type CatalogForeignKey = Schemas['CatalogFkDto'];

export type ClassificationLabel = Schemas['ClassificationLabel'];
export type ClassificationSuggestion = Schemas['ClassificationSuggestion'];
export type ClassificationRecord = Schemas['ClassificationRecord'];
export type SuggestionStatus = Schemas['SuggestionStatus'];
export type ReviewDecision = Schemas['ReviewDecision'];
export type ReviewClassificationRequest = Schemas['ReviewClassificationRequest'];
export type UnmaskSampleRequest = Schemas['UnmaskSampleRequest'];
export type UnmaskSampleResponse = Schemas['UnmaskSampleResponse'];

export type Policy = Schemas['Policy'];
export type CreatePolicyRequest = Schemas['CreatePolicyRequest'];
export type PolicyEnvironment = Schemas['PolicyEnvironment'];
export type TargetMode = Schemas['TargetMode'];
export type PolicyVersion = Schemas['PolicyVersion'];
export type CreatePolicyVersionRequest = Schemas['CreatePolicyVersionRequest'];
export type PolicyVersionState = Schemas['PolicyVersionState'];
export type PolicyDefinition = Schemas['PolicyDefinition'];
export type PolicyTableRule = Schemas['PolicyTableRule'];
export type PolicyColumnRule = Schemas['PolicyColumnRule'];
export type PolicyRowRule = Schemas['PolicyRowRule'];
export type ColumnAction = Schemas['ColumnAction'];
export type PolicyExport = Schemas['PolicyExport'];
export type PreviewSampleSource = Schemas['PreviewSampleSource'];
export type PolicyPreviewRequest = Schemas['PolicyPreviewRequest'];
export type PreviewSamplePair = Schemas['PreviewSamplePair'];
export type ColumnPreviewResult = Schemas['ColumnPreviewResult'];
export type PolicyPreviewResponse = Schemas['PolicyPreviewResponse'];
export type ApprovalRecord = Schemas['ApprovalRecord'];
export type ApprovalDecision = Schemas['ApprovalDecision'];
export type ApprovalDecisionRequest = Schemas['ApprovalDecisionRequest'];
export type PolicyDecisionResponse = Schemas['PolicyDecisionResponse'];

export type Pipeline = Schemas['Pipeline'];
export type CreatePipelineRequest = Schemas['CreatePipelineRequest'];
export type DryRunResponse = Schemas['DryRunResponse'];
export type PlannedReadMode = Schemas['PlannedReadMode'];
export type StartRunRequest = Schemas['StartRunRequest'];
export type AbortRunRequest = Schemas['AbortRunRequest'];
export type Run = Schemas['Run'];
export type RunStatus = Schemas['RunStatus'];
export type RunPartition = Schemas['RunPartition'];
export type PartitionStatus = Schemas['PartitionStatus'];
export type ComplianceReport = Schemas['ComplianceReport'];
export type LineageEdge = Schemas['LineageEdge'];

export type Permission = Schemas['Permission'];
export type PermissionInfo = Schemas['PermissionInfo'];
export type PermissionEffect = Schemas['PermissionEffect'];
export type PermissionOverride = Schemas['PermissionOverride'];

export type RoleRecord = Schemas['RoleRecord'];
export type CreateRoleRequest = Schemas['CreateRoleRequest'];
export type UpdateRoleRequest = Schemas['UpdateRoleRequest'];
export type DeleteRoleResponse = Schemas['DeleteRoleResponse'];

export type CreateUserRequest = Schemas['CreateUserRequest'];
export type UpdateUserRequest = Schemas['UpdateUserRequest'];
export type ResetPasswordRequest = Schemas['ResetPasswordRequest'];
export type RevokeSessionsResponse = Schemas['RevokeSessionsResponse'];
export type DeleteUserResponse = Schemas['DeleteUserResponse'];

export type PqcChallengeResponse = Schemas['PqcChallengeResponse'];
export type PqcEncryptedEnvelope = Schemas['PqcEncryptedEnvelope'];
export type PqcKeyPurpose = Schemas['PqcKeyPurpose'];
export type PqcKeySummary = Schemas['PqcKeySummary'];
export type PqcPublicKeysResponse = Schemas['PqcPublicKeysResponse'];
export type RotatePqcKeysRequest = Schemas['RotatePqcKeysRequest'];

export type SecretRef = Schemas['SecretRef'];
export type CreateSecretRequest = Schemas['CreateSecretRequest'];
export type RotateSecretRequest = Schemas['RotateSecretRequest'];

export type AuditEntry = Schemas['AuditEntry'];
export type AuditListResponse = Schemas['AuditListResponse'];
export type AuditVerifyResponse = Schemas['AuditVerifyResponse'];

export type RealtimeEventKind = Schemas['RealtimeEventKind'];
export type EventSeverity = Schemas['EventSeverity'];
export type RealtimeEvent = Schemas['RealtimeEvent'];
