import type { components } from './generated/schema';

type Schemas = components['schemas'];

export type Role = Schemas['Role'];
export type UserProfile = Schemas['UserProfile'];
export type LoginRequest = Schemas['LoginRequest'];
export type LoginResponse = Schemas['LoginResponse'];
export type ApiTokenStatus = Schemas['ApiTokenStatus'];
export type ApiTokenSummary = Schemas['ApiTokenSummary'];
export type CreateApiTokenRequest = Schemas['CreateApiTokenRequest'];
export type CreateApiTokenResponse = Schemas['CreateApiTokenResponse'];
export type ChangePasswordRequest = Schemas['ChangePasswordRequest'];
export type ChangePasswordResponse = Schemas['ChangePasswordResponse'];

export type Connection = Schemas['Connection'];
export type CreateConnectionRequest = Schemas['CreateConnectionRequest'];
export type UpdateConnectionRequest = Schemas['UpdateConnectionRequest'];
export type TestConnectionRequest = Schemas['TestConnectionRequest'];
export type SinkRecord = Schemas['SinkRecord'];
export type CreateSinkRequest = Schemas['CreateSinkRequest'];
export type UpdateSinkRequest = Schemas['UpdateSinkRequest'];
export type TestSinkRequest = Schemas['TestSinkRequest'];
export type ProbeStepResult = Schemas['ProbeStepResult'];
export type ConnectionTestResponse = Schemas['ConnectionTestResponse'];
export type ProbeJob = Schemas['ProbeJob'];
export type SourceSnapshot = Schemas['SourceSnapshot'];
export type DiscoveryJob = Schemas['DiscoveryJob'];

export type CatalogResponse = Schemas['CatalogResponse'];
export type CatalogTable = Schemas['CatalogTableDto'];
export type CatalogColumn = Schemas['CatalogColumnDto'];

export type SchemaChangeKind = Schemas['SchemaChangeKind'];
export type SchemaChangeSeverity = Schemas['SchemaChangeSeverity'];
export type SchemaChangeStatus = Schemas['SchemaChangeStatus'];
export type SchemaChange = Schemas['SchemaChange'];
export type ResolveSchemaChangeRequest = Schemas['ResolveSchemaChangeRequest'];
export type DriftPolicy = Schemas['DriftPolicy'];

export type ClassificationLabel = Schemas['ClassificationLabel'];
export type ClassificationRecord = Schemas['ClassificationRecord'];
export type ColumnTypeClass = Schemas['ColumnTypeClass'];
export type ColumnRule = Schemas['ColumnRule'];
export type ClassificationRulePackRecord = Schemas['ClassificationRulePackRecord'];
export type CreateClassificationRulePackRequest = Schemas['CreateClassificationRulePackRequest'];
export type UpdateClassificationRulePackRequest = Schemas['UpdateClassificationRulePackRequest'];
export type ClassificationSuggestion = Schemas['ClassificationSuggestion'];
export type SuggestionStatus = Schemas['SuggestionStatus'];
export type ReviewDecision = Schemas['ReviewDecision'];
export type ReviewClassificationRequest = Schemas['ReviewClassificationRequest'];
export type UnmaskSampleRequest = Schemas['UnmaskSampleRequest'];
export type UnmaskSampleResponse = Schemas['UnmaskSampleResponse'];

export type Policy = Schemas['Policy'];
export type CreatePolicyRequest = Schemas['CreatePolicyRequest'];
export type UpdatePolicyRequest = Schemas['UpdatePolicyRequest'];
export type ClonePolicyRequest = Schemas['ClonePolicyRequest'];
export type PolicyEnvironment = Schemas['PolicyEnvironment'];
export type TargetMode = Schemas['TargetMode'];
export type PolicyVersion = Schemas['PolicyVersion'];
export type PolicyVersionSummary = Schemas['PolicyVersionSummary'];
export type CreatePolicyVersionRequest = Schemas['CreatePolicyVersionRequest'];
export type PolicyVersionState = Schemas['PolicyVersionState'];
export type PolicyDefinition = Schemas['PolicyDefinition'];
export type PolicyTableRule = Schemas['PolicyTableRule'];
export type PolicyColumnRule = Schemas['PolicyColumnRule'];
export type PolicyRowRule = Schemas['PolicyRowRule'];
export type TableMode = Schemas['TableMode'];
export type LookupTableMode = Schemas['LookupTableMode'];
export type PolicyCycleBreakEdge = Schemas['PolicyCycleBreakEdge'];
export type PolicyVirtualForeignKey = Schemas['PolicyVirtualForeignKey'];
export type PolicySubsettingConfig = Schemas['PolicySubsettingConfig'];
export type ColumnAction = Schemas['ColumnAction'];
export type ParseErrorFallback = Schemas['ParseErrorFallback'];
export type PathRuleParam = Schemas['PathRuleParam'];
export type FakeKind = Schemas['FakeKind'];
export type GeneralizeMode = Schemas['GeneralizeMode'];
export type LogicalTypeParam = Schemas['LogicalTypeParam'];
export type TransformParams = Schemas['TransformParams'];
export type TransformPresetRecord = Schemas['TransformPresetRecord'];
export type CreateTransformPresetRequest = Schemas['CreateTransformPresetRequest'];
export type UpdateTransformPresetRequest = Schemas['UpdateTransformPresetRequest'];
export type PolicyExport = Schemas['PolicyExport'];
export type ApprovalQueueEntry = Schemas['ApprovalQueueEntry'];
export type PreviewSampleSource = Schemas['PreviewSampleSource'];
export type PolicyPreviewRequest = Schemas['PolicyPreviewRequest'];
export type PreviewSamplePair = Schemas['PreviewSamplePair'];
export type ColumnPreviewResult = Schemas['ColumnPreviewResult'];
export type PolicyPreviewResponse = Schemas['PolicyPreviewResponse'];
export type PolicyPrivacySummaryRequest = Schemas['PolicyPrivacySummaryRequest'];
export type TablePrivacySummary = Schemas['TablePrivacySummary'];
export type RecommendedColumnRule = Schemas['RecommendedColumnRule'];
export type SensitivityRecommendationGroup = Schemas['SensitivityRecommendationGroup'];
export type PolicyPrivacySummaryResponse = Schemas['PolicyPrivacySummaryResponse'];
export type SubsetEstimateProvenance = Schemas['SubsetEstimateProvenance'];
export type SubsetEstimateRole = Schemas['SubsetEstimateRole'];
export type PolicySubsetEstimateRequest = Schemas['PolicySubsetEstimateRequest'];
export type TableSubsetEstimate = Schemas['TableSubsetEstimate'];
export type PolicySubsetEstimateResponse = Schemas['PolicySubsetEstimateResponse'];
export type ApprovalRecord = Schemas['ApprovalRecord'];
export type ApprovalDecisionRequest = Schemas['ApprovalDecisionRequest'];

export type Pipeline = Schemas['Pipeline'];
export type PostJobFailurePolicy = Schemas['PostJobFailurePolicy'];
export type PostJobScript = Schemas['PostJobScript'];
export type PostJobScriptInput = Schemas['PostJobScriptInput'];
export type PostJobScriptStatus = Schemas['PostJobScriptStatus'];
export type PostJobScriptExecution = Schemas['PostJobScriptExecution'];
export type PipelineScheduleStatus = Schemas['PipelineScheduleStatus'];
export type CreatePipelineRequest = Schemas['CreatePipelineRequest'];
export type ClonePipelineRequest = Schemas['ClonePipelineRequest'];
export type UpdatePipelineRequest = Schemas['UpdatePipelineRequest'];
export type UpdatePipelineScheduleRequest = Schemas['UpdatePipelineScheduleRequest'];
export type BulkPipelineScheduleRequest = Schemas['BulkPipelineScheduleRequest'];
export type BulkPipelineScheduleSkipped = Schemas['BulkPipelineScheduleSkipped'];
export type BulkPipelineScheduleError = Schemas['BulkPipelineScheduleError'];
export type BulkPipelineScheduleResponse = Schemas['BulkPipelineScheduleResponse'];
export type DryRunResponse = Schemas['DryRunResponse'];
export type StartRunRequest = Schemas['StartRunRequest'];
export type AbortRunRequest = Schemas['AbortRunRequest'];
export type RetryFailedPartitionsRequest = Schemas['RetryFailedPartitionsRequest'];
export type Run = Schemas['Run'];
export type RunStatus = Schemas['RunStatus'];
export type RunPartition = Schemas['RunPartition'];
export type RunLogLevel = Schemas['RunLogLevel'];
export type RunLogEntry = Schemas['RunLogEntry'];
export type RunLogsResponse = Schemas['RunLogsResponse'];
export type ComplianceReport = Schemas['ComplianceReport'];
export type LineageEdge = Schemas['LineageEdge'];

export type Permission = Schemas['Permission'];
export type PermissionInfo = Schemas['PermissionInfo'];
export type PermissionEffect = Schemas['PermissionEffect'];
export type PermissionOverride = Schemas['PermissionOverride'];

export type RoleRecord = Schemas['RoleRecord'];
export type CreateRoleRequest = Schemas['CreateRoleRequest'];
export type UpdateRoleRequest = Schemas['UpdateRoleRequest'];

export type CreateUserRequest = Schemas['CreateUserRequest'];
export type UpdateUserRequest = Schemas['UpdateUserRequest'];
export type ResetPasswordRequest = Schemas['ResetPasswordRequest'];

export type PqcChallengeResponse = Schemas['PqcChallengeResponse'];
export type PqcEncryptedEnvelope = Schemas['PqcEncryptedEnvelope'];
export type PqcKeySummary = Schemas['PqcKeySummary'];
export type PqcPublicKeysResponse = Schemas['PqcPublicKeysResponse'];
export type RotatePqcKeysRequest = Schemas['RotatePqcKeysRequest'];

export type SecretUsageRef = Schemas['SecretUsageRef'];
export type SecretRef = Schemas['SecretRef'];
export type CreateSecretRequest = Schemas['CreateSecretRequest'];
export type UpdateSecretRequest = Schemas['UpdateSecretRequest'];
export type RotateSecretRequest = Schemas['RotateSecretRequest'];

export type AuditEntry = Schemas['AuditEntry'];

export type NotificationChannelKind = Schemas['NotificationChannelKind'];
export type NotificationChannel = Schemas['NotificationChannel'];
export type CreateNotificationChannelRequest = Schemas['CreateNotificationChannelRequest'];
export type UpdateNotificationChannelRequest = Schemas['UpdateNotificationChannelRequest'];
export type NotificationDeliveryStatus = Schemas['NotificationDeliveryStatus'];
export type NotificationDelivery = Schemas['NotificationDelivery'];

export type RealtimeEventKind = Schemas['RealtimeEventKind'];
export type EventSeverity = Schemas['EventSeverity'];
export type RealtimeEventRouteContext = Schemas['RealtimeEventRouteContext'];
export type RealtimeEvent = Schemas['RealtimeEvent'];
