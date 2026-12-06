import type { components } from './generated/schema';

export type Role = components['schemas']['Role'];
export type SessionUser = components['schemas']['SessionUser'];
export type ApiError = components['schemas']['ApiError'];

export type StorageKind = components['schemas']['StorageKind'];
export type Connection = components['schemas']['Connection'];
export type CreateConnectionRequest = components['schemas']['CreateConnectionRequest'];

export type SinkKind = components['schemas']['SinkKind'];
export type Sink = components['schemas']['Sink'];
export type CreateSinkRequest = components['schemas']['CreateSinkRequest'];

export type BackupSnapshot = components['schemas']['BackupSnapshot'];

export type ClassificationLabel = components['schemas']['ClassificationLabel'];
export type CatalogTable = components['schemas']['CatalogTable'];
export type CatalogColumn = components['schemas']['CatalogColumn'];

export type ClassificationSuggestion = components['schemas']['ClassificationSuggestion'];
export type BulkReviewRequest = components['schemas']['BulkReviewRequest'];
export type BulkReviewResponse = components['schemas']['BulkReviewResponse'];
export type UnmaskSampleRequest = components['schemas']['UnmaskSampleRequest'];
export type UnmaskSampleResponse = components['schemas']['UnmaskSampleResponse'];

export type EnvironmentTag = components['schemas']['EnvironmentTag'];
export type PolicyState = components['schemas']['PolicyState'];
export type ColumnRuleKind = components['schemas']['ColumnRuleKind'];
export type EntityType = components['schemas']['EntityType'];
export type PolicySummary = components['schemas']['PolicySummary'];
export type EntityBinding = components['schemas']['EntityBinding'];
export type PolicyColumnRule = components['schemas']['PolicyColumnRule'];
export type PolicyRowRule = components['schemas']['PolicyRowRule'];
export type PolicyTableConfig = components['schemas']['PolicyTableConfig'];
export type PolicyValidationError = components['schemas']['PolicyValidationError'];
export type PolicyVersion = components['schemas']['PolicyVersion'];
export type UpdatePolicyVersionRequest = components['schemas']['UpdatePolicyVersionRequest'];
export type MaskedPreviewRequest = components['schemas']['MaskedPreviewRequest'];
export type MaskedPreviewResponse = components['schemas']['MaskedPreviewResponse'];

export type PolicyDiffEntry = components['schemas']['PolicyDiffEntry'];
export type ApprovalDecision = components['schemas']['ApprovalDecision'];
export type ApprovalItem = components['schemas']['ApprovalItem'];
export type ApprovalDecisionRequest = components['schemas']['ApprovalDecisionRequest'];

export type ReadMode = components['schemas']['ReadMode'];
export type Pipeline = components['schemas']['Pipeline'];
export type DryRunPlan = components['schemas']['DryRunPlan'];
export type RunProgress = components['schemas']['RunProgress'];
export type PipelineRun = components['schemas']['PipelineRun'];

export type KeyVersionRef = components['schemas']['KeyVersionRef'];
export type ComplianceColumnRule = components['schemas']['ComplianceColumnRule'];
export type RowRuleHit = components['schemas']['RowRuleHit'];
export type CanaryLeakScan = components['schemas']['CanaryLeakScan'];
export type FuzzyPageReport = components['schemas']['FuzzyPageReport'];
export type ComplianceReport = components['schemas']['ComplianceReport'];
