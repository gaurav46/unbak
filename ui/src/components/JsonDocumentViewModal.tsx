import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Info,
  Plus,
  Search,
  TriangleExclamationPoint,
} from 'lucide-react';
import type {
  ClassificationLabel,
  ColumnAction,
  JsonColumnSchema,
  JsonSchemaNode,
  PathRuleParam,
  PolicyEnvironment,
  SecretRef,
} from '../api/types';
import {
  buildHybridSchemaTree,
  buildSingleDocumentTree,
  compileJsonPathRuleMatcher,
  evaluateJsonMaskPreview,
  type HybridSchemaTreeNode,
  type ResolvedJsonPathRuleMatch,
  type SingleDocumentTreeNode,
} from '../lib/jsonDocumentPreview';
import { formatClassificationLabel, formatColumnAction } from '../lib/presentation';
import {
  actionRequiresKeyName,
  actionSupportsKeyName,
  allowedLowerEnvLeafActions,
  COMPOSITE_LEAF_ACTIONS,
  defaultPathRuleForAction,
  isCompositeLeafActionSupported,
  isLowerEnvLeafActionBlocked,
  MAX_PATH_RULES,
  pickPriorityDiscoveredJsonPath,
  validateCompositeLeafRule,
  type PolicyColumnContext,
} from '../lib/transformParams';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { patchLeafSubRule } from './CompositeSubRuleControls';
import { ActionButton, FormField, OutlinedButton, Select, Switch, TextInput } from './FormControls';
import { KeyReferenceField, LeafTransformParamsEditor } from './LeafTransformParamsEditor';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import type { PickerQueryStatus } from './PickerQueryState';
import { ScrollableRegion } from './ScrollableRegion';

export interface JsonDocumentViewModalProps {
  open: boolean;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  tableRef: string;
  columnName: string;
  jsonSchema: JsonColumnSchema | null;
  pathRules: readonly PathRuleParam[];
  environment: PolicyEnvironment;
  classification: ClassificationLabel | null | undefined;
  editable: boolean;
  maxKeepLast: number;
  isLowerEnvPhiDirect: boolean;
  tokenizationKeys: readonly SecretRef[];
  canReadKeys: boolean;
  keysQueryStatus?: PickerQueryStatus;
  draftSourceKey: string;
  onApplyRules: (nextRules: PathRuleParam[]) => void;
}

type ViewMode = 'hybrid' | 'single';
type FieldFilter = 'all' | 'masked' | 'sensitive';

function formatFrequencyPct(frequency: number): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(frequency) ? frequency : 0));
  return `${Math.round(clamped * 100)}%`;
}

function primaryValueTypeLabel(node: JsonSchemaNode): string {
  if (node.path === '$') return 'root';
  if (node.value_types.length === 0) return 'unknown';
  if (node.value_types.length === 1) return node.value_types[0]!;
  const nonNull = node.value_types.filter((t) => t !== 'null');
  return nonNull.length > 0 ? nonNull.join(' | ') : 'null';
}

const SEARCH_ANNOUNCE_DEBOUNCE_MS = 250;
const EMPTY_HIGHLIGHTED_PATHS: ReadonlySet<string> = new Set<string>();

interface TreeFilterState {
  visiblePaths: ReadonlySet<string>;
  matchingLeafCount: number;
}

const EMPTY_TREE_FILTER_STATE: TreeFilterState = {
  visiblePaths: EMPTY_HIGHLIGHTED_PATHS,
  matchingLeafCount: 0,
};

function deepEqualUnknown(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualUnknown(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined);
    const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.hasOwn(bObj, key) || !deepEqualUnknown(aObj[key], bObj[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function arePathRulesEqual(a: readonly PathRuleParam[], b: readonly PathRuleParam[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.path !== right.path ||
      left.action !== right.action ||
      (left.key_name ?? undefined) !== (right.key_name ?? undefined) ||
      !deepEqualUnknown(left.transform_params ?? undefined, right.transform_params ?? undefined)
    ) {
      return false;
    }
  }
  return true;
}

function computeHybridFilterState(
  roots: readonly HybridSchemaTreeNode[],
  query: string,
  filter: FieldFilter,
  matchedRuleByPath: ReadonlyMap<string, ResolvedJsonPathRuleMatch>,
): TreeFilterState {
  const visiblePaths = new Set<string>();
  let matchingLeafCount = 0;

  const visit = (treeNode: HybridSchemaTreeNode): boolean => {
    const { node, children } = treeNode;
    let isMatch = false;
    if (node.is_leaf) {
      const matchesQuery =
        !query || node.path.toLowerCase().includes(query) || node.key.toLowerCase().includes(query);
      if (matchesQuery) {
        if (filter === 'masked') {
          isMatch = matchedRuleByPath.has(node.path);
        } else if (filter === 'sensitive') {
          isMatch = Boolean(node.sensitivity_hint);
        } else {
          isMatch = true;
        }
      }
    }
    if (isMatch) {
      matchingLeafCount += 1;
    }

    let hasVisibleDescendant = false;
    for (const child of children) {
      if (visit(child)) {
        hasVisibleDescendant = true;
      }
    }

    if (isMatch || hasVisibleDescendant) {
      visiblePaths.add(node.path);
      return true;
    }
    return false;
  };

  for (const root of roots) {
    visit(root);
  }
  return { visiblePaths, matchingLeafCount };
}

function computeSingleFilterState(
  root: SingleDocumentTreeNode | null,
  query: string,
  filter: FieldFilter,
  matchedRuleByPath: ReadonlyMap<string, ResolvedJsonPathRuleMatch>,
  nodesByPath: ReadonlyMap<string, JsonSchemaNode>,
): TreeFilterState {
  if (!root) return EMPTY_TREE_FILTER_STATE;
  const visiblePaths = new Set<string>();
  let matchingLeafCount = 0;

  const visit = (treeNode: SingleDocumentTreeNode): boolean => {
    let isMatch = false;
    if (treeNode.isLeaf) {
      const matchesQuery =
        !query ||
        treeNode.normalizedPath.toLowerCase().includes(query) ||
        treeNode.key.toLowerCase().includes(query);
      if (matchesQuery) {
        if (filter === 'masked') {
          isMatch = matchedRuleByPath.has(treeNode.normalizedPath);
        } else if (filter === 'sensitive') {
          isMatch = Boolean(nodesByPath.get(treeNode.normalizedPath)?.sensitivity_hint);
        } else {
          isMatch = true;
        }
      }
    }
    if (isMatch) {
      matchingLeafCount += 1;
    }

    let hasVisibleDescendant = false;
    for (const child of treeNode.children) {
      if (visit(child)) {
        hasVisibleDescendant = true;
      }
    }

    if (isMatch || hasVisibleDescendant) {
      visiblePaths.add(treeNode.instancePath);
      return true;
    }
    return false;
  };

  visit(root);
  return { visiblePaths, matchingLeafCount };
}

function encodeTreeNodeIdSegment(path: string): string {
  return encodeURIComponent(path).replace(
    /[^A-Za-z0-9_-]/g,
    (ch) => `_${ch.charCodeAt(0).toString(16)}_`,
  );
}

function formatFilterResultStatus(count: number): string {
  return `${count} ${count === 1 ? 'matching field' : 'matching fields'}.`;
}

function formatChildPathForPreview(parent: string, key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key)
    ? `${parent}.${key}`
    : `${parent}['${key.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`;
}

function renderHighlightedJsonLiteral(content: string, mediumWeight = false): ReactNode {
  return (
    <mark
      className={`inline-flex items-center gap-1.5 rounded border border-emerald-600 bg-emerald-100 px-1.5 py-0.5 text-emerald-950 ${
        mediumWeight ? 'font-medium' : ''
      }`}
    >
      <span className="sr-only">Masked value: </span>
      <span>{content}</span>
      <span
        aria-hidden="true"
        className="rounded border border-emerald-700/60 bg-emerald-700 px-1 py-0 font-sans text-[10px] font-semibold leading-tight text-white"
      >
        Masked
      </span>
    </mark>
  );
}

function renderFormattedJsonValue(
  value: unknown,
  currentPath: string,
  highlightedPaths: ReadonlySet<string>,
  indentLevel = 0,
): ReactNode {
  const indent = '  '.repeat(indentLevel);
  const childIndent = '  '.repeat(indentLevel + 1);

  if (value === null || value === undefined) {
    const isHighlighted = highlightedPaths.has(currentPath);
    return isHighlighted ? (
      renderHighlightedJsonLiteral('null')
    ) : (
      <span className="text-slate-500">null</span>
    );
  }

  if (typeof value !== 'object') {
    const literal = JSON.stringify(value);
    const isHighlighted = highlightedPaths.has(currentPath);
    return isHighlighted ? (
      renderHighlightedJsonLiteral(literal, true)
    ) : (
      <span className="text-slate-600">{literal}</span>
    );
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-slate-500">[]</span>;
    return (
      <>
        <span className="text-slate-500">{'[\n'}</span>
        {value.map((item, idx) => (
          <span key={`${currentPath}[${idx}]`}>
            {childIndent}
            {renderFormattedJsonValue(
              item,
              `${currentPath}[${idx}]`,
              highlightedPaths,
              indentLevel + 1,
            )}
            {idx < value.length - 1 ? ',' : ''}
            {'\n'}
          </span>
        ))}
        {indent}
        <span className="text-slate-500">{']'}</span>
      </>
    );
  }

  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return <span className="text-slate-500">{'{}'}</span>;
  return (
    <>
      <span className="text-slate-500">{'{\n'}</span>
      {entries.map(([k, v], idx) => {
        const childPath = formatChildPathForPreview(currentPath, k);
        return (
          <span key={childPath}>
            {childIndent}
            <span className="font-medium text-slate-900">{JSON.stringify(k)}</span>
            <span className="text-slate-500">: </span>
            {renderFormattedJsonValue(v, childPath, highlightedPaths, indentLevel + 1)}
            {idx < entries.length - 1 ? ',' : ''}
            {'\n'}
          </span>
        );
      })}
      {indent}
      <span className="text-slate-500">{'}'}</span>
    </>
  );
}

export function JsonDocumentViewModal({
  open,
  onClose,
  returnFocusRef,
  tableRef,
  columnName,
  jsonSchema,
  pathRules,
  environment,
  classification,
  editable,
  maxKeepLast,
  isLowerEnvPhiDirect,
  tokenizationKeys,
  canReadKeys,
  keysQueryStatus,
  draftSourceKey,
  onApplyRules,
}: JsonDocumentViewModalProps) {
  const titleId = useId();
  const hybridTabId = useId();
  const singleTabId = useId();
  const treeTabPanelId = useId();
  const treeNodeIdPrefix = useId();
  const searchInputId = useId();
  const inspectorHeadingId = useId();
  const transformSelectId = useId();
  const manualPathInputId = useId();
  const blockedWarningId = useId();
  const hybridTabRef = useRef<HTMLButtonElement | null>(null);
  const singleTabRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const manualPathButtonRef = useRef<HTMLButtonElement | null>(null);
  const transformSelectRef = useRef<HTMLSelectElement | null>(null);
  const keepEditingBtnRef = useRef<HTMLButtonElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const searchAnnounceTimerRef = useRef<number | null>(null);
  const latestMatchingLeafCountRef = useRef<number>(0);

  const columnContext = useMemo<PolicyColumnContext>(
    () => ({
      environment,
      classification: classification ?? undefined,
    }),
    [environment, classification],
  );
  const allowedLowerEnvLeafActionSet = useMemo(
    () => new Set(allowedLowerEnvLeafActions(columnContext)),
    [columnContext],
  );

  const [draftRules, setDraftRules] = useState<PathRuleParam[]>(() =>
    pathRules.map((r) => ({
      ...r,
      transform_params: r.transform_params ? structuredClone(r.transform_params) : undefined,
    })),
  );
  const [viewMode, setViewMode] = useState<ViewMode>('hybrid');
  const [livePreview, setLivePreview] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [fieldFilter, setFieldFilter] = useState<FieldFilter>('all');
  const [collapsedPaths, setCollapsedPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [rowIndex, setRowIndex] = useState<number>(0);
  const [statusAnnouncement, setStatusAnnouncement] = useState<string | null>(null);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState<boolean>(false);

  const hasUnsavedChanges = useMemo(
    () => !arePathRulesEqual(draftRules, pathRules),
    [draftRules, pathRules],
  );
  const isDiscardConfirmVisible = showDiscardConfirm && hasUnsavedChanges;

  useEffect(() => {
    if (isDiscardConfirmVisible) {
      keepEditingBtnRef.current?.focus();
    }
  }, [isDiscardConfirmVisible]);

  useEffect(() => {
    return () => {
      if (searchAnnounceTimerRef.current !== null) {
        window.clearTimeout(searchAnnounceTimerRef.current);
        searchAnnounceTimerRef.current = null;
      }
    };
  }, []);

  const clearPendingSearchAnnouncement = () => {
    if (searchAnnounceTimerRef.current !== null) {
      window.clearTimeout(searchAnnounceTimerRef.current);
      searchAnnounceTimerRef.current = null;
    }
  };

  const announceStatus = (nextMessage: string) => {
    setStatusAnnouncement((prev) => (prev === nextMessage ? `${nextMessage}\u200B` : nextMessage));
  };

  const nodesByPath = useMemo(() => {
    const map = new Map<string, JsonSchemaNode>();
    for (const n of jsonSchema?.nodes ?? []) {
      map.set(n.path, n);
    }
    return map;
  }, [jsonSchema]);

  const initialSelectedPath = useMemo(() => {
    const firstRulePath = pathRules[0]?.path?.trim();
    if (firstRulePath && nodesByPath.has(firstRulePath)) return firstRulePath;
    const priority = pickPriorityDiscoveredJsonPath(jsonSchema);
    if (priority) return priority;
    return firstRulePath || null;
  }, [jsonSchema, nodesByPath, pathRules]);

  const [selectedPath, setSelectedPath] = useState<string | null>(initialSelectedPath);
  const [selectedManualRuleIndex, setSelectedManualRuleIndex] = useState<number | null>(() => {
    if (initialSelectedPath && !nodesByPath.has(initialSelectedPath) && pathRules.length > 0) {
      return 0;
    }
    return null;
  });

  const sampleDocuments = useMemo(
    () => jsonSchema?.sample_documents ?? [],
    [jsonSchema?.sample_documents],
  );
  const safeRowIndex =
    sampleDocuments.length > 0 ? Math.min(rowIndex, sampleDocuments.length - 1) : 0;
  const activeSampleDoc = sampleDocuments[safeRowIndex];

  const hybridRoots = useMemo(
    () => buildHybridSchemaTree(jsonSchema?.nodes ?? []),
    [jsonSchema?.nodes],
  );

  const singleDocRoot = useMemo(
    () => (activeSampleDoc !== undefined ? buildSingleDocumentTree(activeSampleDoc) : null),
    [activeSampleDoc],
  );

  const hasDiscoveredSchema = Boolean(jsonSchema && jsonSchema.nodes.length > 0);
  const scannedRowsCount = jsonSchema?.sampled_rows ?? 0;

  const compiledRuleMatcher = useMemo(() => compileJsonPathRuleMatcher(draftRules), [draftRules]);

  const matchedRuleByPath = useMemo(() => {
    const map = new Map<string, ResolvedJsonPathRuleMatch>();
    const visited = new Set<string>();
    const resolvePath = (path: string) => {
      if (visited.has(path)) return;
      visited.add(path);
      const matched = compiledRuleMatcher.resolveRule(path);
      if (matched) {
        map.set(path, matched);
      }
    };

    for (const node of jsonSchema?.nodes ?? []) {
      resolvePath(node.path);
    }

    if (singleDocRoot) {
      const stack: SingleDocumentTreeNode[] = [singleDocRoot];
      while (stack.length > 0) {
        const current = stack.pop()!;
        resolvePath(current.normalizedPath);
        for (const child of current.children) {
          stack.push(child);
        }
      }
    }

    return map;
  }, [compiledRuleMatcher, jsonSchema?.nodes, singleDocRoot]);

  const maskedFieldCount = useMemo(() => {
    if (!hasDiscoveredSchema) return draftRules.length;
    let count = 0;
    for (const node of jsonSchema?.nodes ?? []) {
      if (node.is_leaf && matchedRuleByPath.has(node.path)) {
        count += 1;
      }
    }
    return count;
  }, [hasDiscoveredSchema, jsonSchema?.nodes, draftRules.length, matchedRuleByPath]);

  const customRules = useMemo(
    () =>
      draftRules
        .map((rule, index) => ({ rule, index }))
        .filter(({ rule }) => !nodesByPath.get(rule.path.trim())?.is_leaf),
    [draftRules, nodesByPath],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const hasActiveFilter = normalizedQuery.length > 0 || fieldFilter !== 'all';

  const hybridFilterState = useMemo(
    () =>
      hasDiscoveredSchema && viewMode === 'hybrid'
        ? computeHybridFilterState(hybridRoots, normalizedQuery, fieldFilter, matchedRuleByPath)
        : EMPTY_TREE_FILTER_STATE,
    [hasDiscoveredSchema, viewMode, hybridRoots, normalizedQuery, fieldFilter, matchedRuleByPath],
  );

  const singleFilterState = useMemo(
    () =>
      singleDocRoot && viewMode === 'single'
        ? computeSingleFilterState(
            singleDocRoot,
            normalizedQuery,
            fieldFilter,
            matchedRuleByPath,
            nodesByPath,
          )
        : EMPTY_TREE_FILTER_STATE,
    [singleDocRoot, viewMode, normalizedQuery, fieldFilter, matchedRuleByPath, nodesByPath],
  );

  const matchingLeafCount =
    viewMode === 'hybrid'
      ? hybridFilterState.matchingLeafCount
      : singleFilterState.matchingLeafCount;

  useEffect(() => {
    latestMatchingLeafCountRef.current = matchingLeafCount;
  }, [matchingLeafCount]);

  const handleViewModeChange = (nextMode: ViewMode) => {
    clearPendingSearchAnnouncement();
    setViewMode(nextMode);
  };

  const handleSearchQueryChange = (nextQuery: string) => {
    setSearchQuery(nextQuery);
    clearPendingSearchAnnouncement();
    searchAnnounceTimerRef.current = window.setTimeout(() => {
      searchAnnounceTimerRef.current = null;
      announceStatus(formatFilterResultStatus(latestMatchingLeafCountRef.current));
    }, SEARCH_ANNOUNCE_DEBOUNCE_MS);
  };

  const handleFieldFilterChange = (nextFilter: FieldFilter) => {
    clearPendingSearchAnnouncement();
    setFieldFilter(nextFilter);
    const nextCount =
      nextFilter === fieldFilter
        ? matchingLeafCount
        : viewMode === 'hybrid'
          ? hasDiscoveredSchema
            ? computeHybridFilterState(hybridRoots, normalizedQuery, nextFilter, matchedRuleByPath)
                .matchingLeafCount
            : 0
          : computeSingleFilterState(
              singleDocRoot,
              normalizedQuery,
              nextFilter,
              matchedRuleByPath,
              nodesByPath,
            ).matchingLeafCount;
    announceStatus(formatFilterResultStatus(nextCount));
  };

  const toggleCollapse = (path: string) => {
    setCollapsedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  };

  // Resolve currently inspected rule & metadata using shared matcher
  const resolvedSelectedMatch =
    selectedManualRuleIndex === null && selectedPath
      ? (matchedRuleByPath.get(selectedPath) ??
        compiledRuleMatcher.resolveRule(selectedPath) ??
        null)
      : null;

  const inspectedRuleIndex =
    selectedManualRuleIndex !== null && selectedManualRuleIndex < draftRules.length
      ? selectedManualRuleIndex
      : resolvedSelectedMatch?.matchKind === 'direct'
        ? resolvedSelectedMatch.ruleIndex
        : -1;
  const inspectedRule = inspectedRuleIndex >= 0 ? draftRules[inspectedRuleIndex] : null;
  const inheritedMatch =
    selectedManualRuleIndex === null && resolvedSelectedMatch?.matchKind === 'inherited'
      ? resolvedSelectedMatch
      : null;
  const inspectedPath =
    selectedManualRuleIndex !== null && inspectedRule ? inspectedRule.path : (selectedPath ?? '');
  const inspectedNode = inspectedPath ? (nodesByPath.get(inspectedPath) ?? null) : null;
  const isManualPathSelection = selectedManualRuleIndex !== null || !inspectedNode?.is_leaf;

  const isInspectedActionUnsupported = inspectedRule
    ? !isCompositeLeafActionSupported(inspectedRule.action)
    : false;
  const isInheritedActionUnsupported =
    !inspectedRule && inheritedMatch
      ? !isCompositeLeafActionSupported(inheritedMatch.rule.action)
      : false;
  const activeUnsupportedAction =
    isInspectedActionUnsupported && inspectedRule
      ? inspectedRule.action
      : isInheritedActionUnsupported && inheritedMatch
        ? inheritedMatch.rule.action
        : null;
  const isInspectedActionBlocked = inspectedRule
    ? isLowerEnvLeafActionBlocked(inspectedRule.action, columnContext)
    : false;
  const hasInspectedActionError = activeUnsupportedAction !== null || isInspectedActionBlocked;

  const isAtMaxPathRules = draftRules.length >= MAX_PATH_RULES;
  const exceedsMaxPathRules = draftRules.length > MAX_PATH_RULES;

  const duplicatePaths = useMemo(() => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const rule of draftRules) {
      const trimmed = rule.path.trim();
      if (!trimmed) continue;
      if (seen.has(trimmed)) {
        duplicates.add(trimmed);
      } else {
        seen.add(trimmed);
      }
    }
    return duplicates;
  }, [draftRules]);

  const hasDuplicateDraftPath = duplicatePaths.size > 0;

  let firstInvalidLeafRule: {
    rule: (typeof draftRules)[number];
    validation: ReturnType<typeof validateCompositeLeafRule>;
  } | null = null;
  for (const rule of draftRules) {
    const validation = validateCompositeLeafRule(rule, { columnContext });
    if (!validation.valid) {
      firstInvalidLeafRule = { rule, validation };
      break;
    }
  }

  const inspectedLeafValidation = inspectedRule
    ? validateCompositeLeafRule(inspectedRule, { columnContext })
    : null;

  const hasInvalidDraftRule = useMemo(
    () =>
      draftRules.length === 0 ||
      draftRules.length > MAX_PATH_RULES ||
      hasDuplicateDraftPath ||
      draftRules.some(
        (r) =>
          !r.path.trim().startsWith('$') ||
          !isCompositeLeafActionSupported(r.action) ||
          isLowerEnvLeafActionBlocked(r.action, columnContext),
      ) ||
      firstInvalidLeafRule !== null,
    [draftRules, hasDuplicateDraftPath, columnContext, firstInvalidLeafRule],
  );

  const trimmedInspectedPath = inspectedPath.trim();
  const manualPathError =
    isManualPathSelection && inspectedRuleIndex >= 0
      ? !trimmedInspectedPath.startsWith('$')
        ? 'JSONPath must start with $ (for example, $.patient.ssn)'
        : duplicatePaths.has(trimmedInspectedPath)
          ? `Duplicate JSONPath "${trimmedInspectedPath}". Each rule must target a unique path.`
          : null
      : null;

  const applyDisabledReason = useMemo(() => {
    if (!editable || !hasInvalidDraftRule) return undefined;
    if (draftRules.length === 0) {
      return 'Add at least one JSONPath rule before applying.';
    }
    if (draftRules.length > MAX_PATH_RULES) {
      return `Remove rules to stay within the maximum of ${MAX_PATH_RULES} JSONPath rules.`;
    }
    if (draftRules.some((r) => !r.path.trim().startsWith('$'))) {
      return 'Fix JSONPath rules so every path starts with $ before applying.';
    }
    if (hasDuplicateDraftPath) {
      return 'Remove or rename duplicate JSONPath rules before applying.';
    }
    if (draftRules.some((r) => !isCompositeLeafActionSupported(r.action))) {
      return 'Replace unsupported leaf transform actions before applying.';
    }
    if (draftRules.some((r) => isLowerEnvLeafActionBlocked(r.action, columnContext))) {
      return 'Replace blocked leaf transform actions before applying.';
    }
    if (firstInvalidLeafRule?.validation.firstError) {
      const pathLabel = firstInvalidLeafRule.rule.path.trim() || 'Draft rule';
      return `${pathLabel}: ${firstInvalidLeafRule.validation.firstError}`;
    }
    return 'Fix invalid leaf transform parameters before applying.';
  }, [
    editable,
    hasInvalidDraftRule,
    draftRules,
    hasDuplicateDraftPath,
    columnContext,
    firstInvalidLeafRule,
  ]);

  const handleRequestClose = () => {
    if (editable && hasUnsavedChanges) {
      setShowDiscardConfirm(true);
      announceStatus('Unsaved masking rule changes. Choose Discard changes or Keep editing.');
      return;
    }
    setShowDiscardConfirm(false);
    onClose();
  };

  const handleEditWildcardRule = () => {
    if (!inheritedMatch) return;
    setSelectedManualRuleIndex(inheritedMatch.ruleIndex);
    setSelectedPath(inheritedMatch.rule.path);
  };

  const handleCreateFieldOverride = () => {
    if (!editable || !inspectedPath || !inheritedMatch || draftRules.length >= MAX_PATH_RULES) {
      return;
    }
    const overrideRule: PathRuleParam = {
      path: inspectedPath,
      action: inheritedMatch.rule.action,
      key_name: inheritedMatch.rule.key_name,
      transform_params: inheritedMatch.rule.transform_params
        ? structuredClone(inheritedMatch.rule.transform_params)
        : undefined,
    };
    setDraftRules((prev) => [...prev, overrideRule]);
    setSelectedManualRuleIndex(null);
    setSelectedPath(inspectedPath);
  };

  const handleViewTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    const nextMode: ViewMode =
      event.key === 'Home'
        ? 'hybrid'
        : event.key === 'End'
          ? 'single'
          : viewMode === 'hybrid'
            ? 'single'
            : 'hybrid';
    handleViewModeChange(nextMode);
    if (nextMode === 'hybrid') {
      hybridTabRef.current?.focus();
    } else {
      singleTabRef.current?.focus();
    }
  };

  const handleSelectLeafTransform = (nextValue: string) => {
    if (!editable || !inspectedPath) return;
    if (nextValue === 'unmasked') {
      if (inspectedRuleIndex >= 0) {
        setDraftRules((prev) => prev.filter((_, idx) => idx !== inspectedRuleIndex));
        if (selectedManualRuleIndex !== null) {
          setSelectedManualRuleIndex(null);
        }
      }
      return;
    }

    const nextAction = nextValue as ColumnAction;
    if (inspectedRuleIndex >= 0) {
      setDraftRules((prev) =>
        prev.map((rule, idx) =>
          idx === inspectedRuleIndex
            ? patchLeafSubRule(rule, { action: nextAction }, columnContext)
            : rule,
        ),
      );
    } else {
      if (draftRules.length >= MAX_PATH_RULES) return;
      const seeded = patchLeafSubRule(
        defaultPathRuleForAction('json_mask', inspectedPath, columnContext, jsonSchema),
        { action: nextAction },
        columnContext,
      );
      setDraftRules((prev) => [...prev, seeded]);
    }
  };

  const handlePatchInspectedRule = (patch: Partial<PathRuleParam>) => {
    if (!editable || inspectedRuleIndex < 0) return;
    setDraftRules((prev) =>
      prev.map((rule, idx) =>
        idx === inspectedRuleIndex ? patchLeafSubRule(rule, patch, columnContext) : rule,
      ),
    );
  };

  const focusSearchFallback = useCallback(() => {
    const searchInput = searchInputRef.current;
    if (!searchInput || !searchInput.isConnected || searchInput.disabled) return false;
    searchInput.focus();
    return document.activeElement === searchInput;
  }, []);

  const armRemoveRuleFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(editable && inspectedRule),
    returnFocusRef: inspectedNode ? transformSelectRef : manualPathButtonRef,
    fallbackRef: inspectedNode ? manualPathButtonRef : searchInputRef,
    onFallbackFocus: focusSearchFallback,
    fallbackToMainContent: false,
  });

  const handleRemoveInspectedRule = () => {
    if (!editable || inspectedRuleIndex < 0) return;
    armRemoveRuleFocusRestore();
    setDraftRules((prev) => prev.filter((_, idx) => idx !== inspectedRuleIndex));
    if (selectedManualRuleIndex !== null) {
      setSelectedManualRuleIndex(null);
      setSelectedPath(null);
    }
  };

  const handleAddManualRule = () => {
    if (!editable || draftRules.length >= MAX_PATH_RULES) return;
    const existingSet = new Set(draftRules.map((r) => r.path.trim()));
    const candidate = pickPriorityDiscoveredJsonPath(jsonSchema, existingSet);
    const seededPath = candidate && !existingSet.has(candidate) ? candidate : '$';
    const nextRule = defaultPathRuleForAction('json_mask', seededPath, columnContext, jsonSchema);
    const nextIndex = draftRules.length;
    setDraftRules((prev) => [...prev, nextRule]);
    setSelectedPath(nextRule.path);
    setSelectedManualRuleIndex(nodesByPath.get(nextRule.path)?.is_leaf ? null : nextIndex);
  };

  const previewResult = useMemo(() => {
    if (!livePreview || activeSampleDoc === undefined) return null;
    return evaluateJsonMaskPreview(activeSampleDoc, draftRules);
  }, [livePreview, activeSampleDoc, draftRules]);

  const hasPreviewResult = previewResult !== null;
  const previewOriginal = previewResult?.original;
  const formattedOriginalPreview = useMemo(
    () =>
      hasPreviewResult
        ? renderFormattedJsonValue(previewOriginal, '$', EMPTY_HIGHLIGHTED_PATHS)
        : null,
    [hasPreviewResult, previewOriginal],
  );

  const formattedTransformedPreview = useMemo(
    () =>
      previewResult
        ? renderFormattedJsonValue(previewResult.transformed, '$', previewResult.transformedPaths)
        : null,
    [previewResult],
  );

  const stepRow = (delta: -1 | 1) => {
    if (sampleDocuments.length === 0) return;
    clearPendingSearchAnnouncement();
    const nextIndex = (safeRowIndex + delta + sampleDocuments.length) % sampleDocuments.length;
    setRowIndex(nextIndex);
    announceStatus(`Showing row ${nextIndex + 1} of ${sampleDocuments.length}.`);
  };

  const renderHybridNode = (treeNode: HybridSchemaTreeNode): ReactNode => {
    if (!hybridFilterState.visiblePaths.has(treeNode.node.path)) return null;
    const { node, children } = treeNode;
    const isContainer = children.length > 0;
    const isCollapsed = collapsedPaths.has(node.path);
    const matchingRule = matchedRuleByPath.get(node.path);
    const isSelected = selectedManualRuleIndex === null && selectedPath === node.path;
    const childrenId = `${treeNodeIdPrefix}-hybrid-${encodeTreeNodeIdSegment(node.path)}`;

    return (
      <div key={node.path} className={node.depth > 0 ? 'pl-4' : ''}>
        {isContainer ? (
          <>
            <button
              type="button"
              aria-expanded={!isCollapsed}
              aria-controls={!isCollapsed ? childrenId : undefined}
              onClick={() => toggleCollapse(node.path)}
              className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs text-slate-800 hover:bg-slate-100"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                {isCollapsed ? (
                  <ChevronRight
                    className="h-3.5 w-3.5 shrink-0 text-slate-500"
                    aria-hidden="true"
                  />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                )}
                <span className="truncate font-mono font-medium">{node.key}</span>
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                  {primaryValueTypeLabel(node)}
                </span>
              </span>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-500">
                {formatFrequencyPct(node.frequency)}
              </span>
            </button>
            {!isCollapsed && (
              <div id={childrenId} className="space-y-0.5">
                {children.map((child) => renderHybridNode(child))}
              </div>
            )}
          </>
        ) : (
          <button
            type="button"
            aria-current={isSelected ? 'true' : undefined}
            data-testid={`doc-tree-node-${node.path}`}
            onClick={() => {
              setSelectedPath(node.path);
              setSelectedManualRuleIndex(null);
            }}
            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
              isSelected
                ? 'bg-emerald-50 text-slate-950 ring-1 ring-emerald-300'
                : 'text-slate-800 hover:bg-slate-100'
            }`}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate font-mono font-medium">{node.key}</span>
              <span className="shrink-0 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                {primaryValueTypeLabel(node)}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-2">
              <span className="font-mono text-[11px] tabular-nums text-slate-500">
                {formatFrequencyPct(node.frequency)}
              </span>
              {matchingRule ? (
                <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-900">
                  {formatColumnAction(matchingRule.rule.action)}
                </span>
              ) : (
                <span className="text-[11px] text-slate-500">Unmasked</span>
              )}
            </span>
          </button>
        )}
      </div>
    );
  };

  const renderSingleNode = (treeNode: SingleDocumentTreeNode): ReactNode => {
    if (!singleFilterState.visiblePaths.has(treeNode.instancePath)) return null;
    const isContainer = treeNode.children.length > 0;
    const isCollapsed = collapsedPaths.has(treeNode.instancePath);
    const matchingRule = matchedRuleByPath.get(treeNode.normalizedPath);
    const isSelected = selectedManualRuleIndex === null && selectedPath === treeNode.normalizedPath;
    const childrenId = `${treeNodeIdPrefix}-single-${encodeTreeNodeIdSegment(treeNode.instancePath)}`;

    return (
      <div key={treeNode.instancePath} className={treeNode.depth > 0 ? 'pl-4' : ''}>
        {isContainer ? (
          <>
            <button
              type="button"
              aria-expanded={!isCollapsed}
              aria-controls={!isCollapsed ? childrenId : undefined}
              onClick={() => toggleCollapse(treeNode.instancePath)}
              className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs text-slate-800 hover:bg-slate-100"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                {isCollapsed ? (
                  <ChevronRight
                    className="h-3.5 w-3.5 shrink-0 text-slate-500"
                    aria-hidden="true"
                  />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                )}
                <span className="truncate font-mono font-medium">{treeNode.key}</span>
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                  {treeNode.instancePath === '$' ? 'root' : treeNode.valueType}
                </span>
              </span>
            </button>
            {!isCollapsed && (
              <div id={childrenId} className="space-y-0.5">
                {treeNode.children.map((child) => renderSingleNode(child))}
              </div>
            )}
          </>
        ) : (
          <button
            type="button"
            aria-current={isSelected ? 'true' : undefined}
            data-testid={`single-tree-node-${treeNode.instancePath}`}
            onClick={() => {
              setSelectedPath(treeNode.normalizedPath);
              setSelectedManualRuleIndex(null);
            }}
            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
              isSelected
                ? 'bg-emerald-50 text-slate-950 ring-1 ring-emerald-300'
                : 'text-slate-800 hover:bg-slate-100'
            }`}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 font-mono font-medium">{treeNode.key}</span>
              <span className="truncate font-mono text-[11px] text-slate-500">
                {treeNode.leafValue}
              </span>
            </span>
            <span className="shrink-0">
              {matchingRule ? (
                <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-900">
                  {formatColumnAction(matchingRule.rule.action)}
                </span>
              ) : (
                <span className="text-[11px] text-slate-500">Unmasked</span>
              )}
            </span>
          </button>
        )}
      </div>
    );
  };

  return (
    <ModalDialog
      open={open}
      onClose={handleRequestClose}
      labelledBy={titleId}
      returnFocusRef={returnFocusRef}
      dialogTestId="json-document-view-modal"
      className="flex h-[min(760px,90vh)] w-[min(1260px,96vw)] max-w-none flex-col overflow-hidden rounded-xl border border-slate-200 bg-white p-0 shadow-2xl"
    >
      {/* Top Header Bar */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white px-5 py-3">
        {/* Left: Breadcrumb & Compact Badge */}
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <h2
            id={titleId}
            className="flex min-w-0 items-center gap-1.5 truncate font-mono text-sm text-slate-600"
          >
            <span className="truncate">{tableRef}</span>
            <span className="text-slate-400" aria-hidden="true">
              /
            </span>
            <span className="truncate font-semibold text-slate-950">{columnName}</span>
          </h2>
          <span
            data-testid="document-view-scan-badge"
            className="inline-flex shrink-0 items-center rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-xs font-medium text-slate-600"
          >
            {hasDiscoveredSchema
              ? `${formatColumnAction('json_mask')} · ${scannedRowsCount} ${scannedRowsCount === 1 ? 'row' : 'rows'} scanned`
              : `${formatColumnAction('json_mask')} · No discovery data`}
          </span>
        </div>

        {/* Center: Hybrid / Single Segmented Toggle */}
        <div
          className="inline-flex shrink-0 items-center rounded-lg border border-slate-200 bg-slate-50 p-0.5"
          role="tablist"
          aria-label="Document view mode"
        >
          <button
            ref={hybridTabRef}
            id={hybridTabId}
            type="button"
            role="tab"
            aria-selected={viewMode === 'hybrid'}
            aria-controls={viewMode === 'hybrid' ? treeTabPanelId : undefined}
            tabIndex={viewMode === 'hybrid' ? 0 : -1}
            data-testid="doc-view-tab-hybrid"
            onClick={() => handleViewModeChange('hybrid')}
            onKeyDown={handleViewTabKeyDown}
            className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
              viewMode === 'hybrid'
                ? 'bg-emerald-700 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Hybrid view
          </button>
          <button
            ref={singleTabRef}
            id={singleTabId}
            type="button"
            role="tab"
            aria-selected={viewMode === 'single'}
            aria-controls={viewMode === 'single' ? treeTabPanelId : undefined}
            tabIndex={viewMode === 'single' ? 0 : -1}
            data-testid="doc-view-tab-single"
            onClick={() => handleViewModeChange('single')}
            onKeyDown={handleViewTabKeyDown}
            className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
              viewMode === 'single'
                ? 'bg-emerald-700 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Single view
          </button>
        </div>

        {/* Right: Live preview toggle, Cancel, Apply */}
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <div className="inline-flex items-center gap-2">
            <span className="text-xs font-medium text-slate-800">Live preview</span>
            <Switch
              size="sm"
              checked={livePreview}
              aria-label="Live preview"
              data-testid="doc-view-live-preview-toggle"
              onClick={() => setLivePreview((prev) => !prev)}
            />
          </div>
          <div className="hidden h-5 w-px bg-slate-200 sm:block" aria-hidden="true" />
          <OutlinedButton
            ref={cancelButtonRef}
            type="button"
            size="sm"
            onClick={handleRequestClose}
          >
            Cancel
          </OutlinedButton>
          <ActionButton
            type="button"
            size="sm"
            data-testid="doc-view-apply-button"
            disabled={!editable || hasInvalidDraftRule}
            disabledReason={applyDisabledReason}
            onClick={() => {
              setShowDiscardConfirm(false);
              onApplyRules(draftRules);
              onClose();
            }}
          >
            Apply {draftRules.length} {draftRules.length === 1 ? 'rule' : 'rules'}
          </ActionButton>
        </div>
      </header>

      {/* Inline Unsaved Changes Confirmation Bar */}
      {isDiscardConfirmVisible && (
        <div
          role="region"
          aria-label="Unsaved changes confirmation"
          data-testid="doc-view-discard-confirm"
          className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-amber-200 bg-amber-50 px-5 py-2.5 text-xs text-amber-950"
        >
          <div className="flex items-center gap-2">
            <TriangleExclamationPoint
              className="h-4 w-4 shrink-0 text-amber-700"
              aria-hidden="true"
            />
            <span className="font-medium">
              You have unsaved masking rule changes. Discard them before closing?
            </span>
          </div>
          <div className="flex items-center gap-2">
            <OutlinedButton
              ref={keepEditingBtnRef}
              type="button"
              size="sm"
              data-testid="doc-view-keep-editing"
              onClick={() => {
                setShowDiscardConfirm(false);
                cancelButtonRef.current?.focus();
              }}
            >
              Keep editing
            </OutlinedButton>
            <OutlinedButton
              type="button"
              size="sm"
              data-testid="doc-view-discard-changes"
              tone="danger"
              onClick={() => {
                setShowDiscardConfirm(false);
                onClose();
              }}
            >
              Discard changes
            </OutlinedButton>
          </div>
        </div>
      )}

      {/* Main 3-Pane Body */}
      <div
        data-testid="doc-view-body"
        className="flex min-h-0 flex-1 flex-col divide-y divide-slate-200 overflow-y-auto lg:flex-row lg:divide-x lg:divide-y-0 lg:overflow-hidden"
      >
        {/* 1. Left Pane: Search, Filter Chips, Schema Tree / Single View */}
        <div
          data-testid="doc-view-schema-pane"
          className={`flex min-h-0 w-full shrink-0 flex-col bg-white ${
            livePreview ? 'lg:w-[36%]' : 'lg:w-[54%]'
          }`}
        >
          {/* Search & Filter Controls */}
          <div className="shrink-0 space-y-2.5 border-b border-slate-200 p-3.5">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <TextInput
                ref={searchInputRef}
                id={searchInputId}
                type="text"
                value={searchQuery}
                onChange={(e) => handleSearchQueryChange(e.target.value)}
                aria-label="Filter JSON fields"
                data-testid="doc-view-field-search"
                placeholder="Filter JSON fields..."
                className="h-9 w-full rounded-lg pl-8 pr-3 text-xs focus:border-emerald-600"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                className="flex flex-wrap items-center gap-1.5"
                role="group"
                aria-label="Field filters"
              >
                <button
                  type="button"
                  aria-pressed={fieldFilter === 'all'}
                  data-testid="doc-view-filter-all"
                  onClick={() => handleFieldFilterChange('all')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    fieldFilter === 'all'
                      ? 'bg-emerald-700 text-white'
                      : 'border border-outline bg-slate-50 text-slate-600 hover:text-slate-900'
                  }`}
                >
                  All fields
                </button>
                <button
                  type="button"
                  aria-pressed={fieldFilter === 'masked'}
                  data-testid="doc-view-filter-masked"
                  onClick={() => handleFieldFilterChange('masked')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    fieldFilter === 'masked'
                      ? 'bg-emerald-700 text-white'
                      : 'border border-outline bg-slate-50 text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Masked ({maskedFieldCount})
                </button>
                <button
                  type="button"
                  aria-pressed={fieldFilter === 'sensitive'}
                  data-testid="doc-view-filter-sensitive"
                  onClick={() => handleFieldFilterChange('sensitive')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    fieldFilter === 'sensitive'
                      ? 'bg-emerald-700 text-white'
                      : 'border border-outline bg-slate-50 text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Sensitive
                </button>
              </div>

              {editable && (
                <OutlinedButton
                  ref={manualPathButtonRef}
                  type="button"
                  size="sm"
                  data-testid="doc-view-add-manual-rule"
                  disabled={isAtMaxPathRules}
                  disabledReason={
                    isAtMaxPathRules
                      ? `Maximum of ${MAX_PATH_RULES} JSONPath rules reached`
                      : undefined
                  }
                  onClick={handleAddManualRule}
                  tone="primary"
                  className="shrink-0 whitespace-nowrap"
                >
                  <Plus className="h-3 w-3" aria-hidden="true" />
                  Manual path
                </OutlinedButton>
              )}
            </div>
          </div>

          {/* Single view row stepper bar */}
          {viewMode === 'single' && sampleDocuments.length > 0 && (
            <div className="flex shrink-0 items-center justify-between border-b border-slate-200 bg-slate-50/80 px-3.5 py-2">
              <span className="text-[11px] font-medium text-slate-600">Sampled document</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Previous sampled row"
                  data-testid="single-view-prev-row"
                  onClick={() => stepRow(-1)}
                  className="flex h-6 w-6 items-center justify-center rounded border border-outline bg-white text-slate-600 hover:bg-slate-100"
                >
                  <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <span
                  data-testid="single-view-row-counter"
                  className="px-1 font-mono text-[11px] font-medium tabular-nums text-slate-800"
                >
                  Row {safeRowIndex + 1} / {sampleDocuments.length}
                </span>
                <button
                  type="button"
                  aria-label="Next sampled row"
                  data-testid="single-view-next-row"
                  onClick={() => stepRow(1)}
                  className="flex h-6 w-6 items-center justify-center rounded border border-outline bg-white text-slate-600 hover:bg-slate-100"
                >
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

          {/* Tree / Empty-discovery Content */}
          <div
            id={treeTabPanelId}
            role="tabpanel"
            aria-labelledby={viewMode === 'hybrid' ? hybridTabId : singleTabId}
            className="min-h-0 flex-1 px-2 py-2 lg:overflow-y-auto"
            data-testid="doc-view-tree"
          >
            {jsonSchema?.truncated && (
              <div className="mb-2 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Discovery schema was truncated to stay within depth/path limits. Use{' '}
                  <strong>Manual path</strong> for deeper keys.
                </span>
              </div>
            )}

            {viewMode === 'hybrid' ? (
              hasDiscoveredSchema ? (
                hasActiveFilter && matchingLeafCount === 0 ? (
                  <div
                    data-testid="doc-view-empty-filter"
                    className="m-2 rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-600"
                  >
                    No JSON fields match the current filter.
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {hybridRoots.map((root) => renderHybridNode(root))}
                  </div>
                )
              ) : (
                <div
                  data-testid="document-view-empty-discovery"
                  className="m-2 space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-700"
                >
                  <div className="flex items-start gap-2">
                    <Info className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
                    <div className="space-y-1">
                      <p className="font-semibold text-slate-900">
                        No discovered JSON schema available
                      </p>
                      <p className="text-[11px] text-slate-600">
                        Run snapshot discovery to inspect nested keys and field frequencies
                        automatically, or author manual JSONPath rules below without losing existing
                        rules.
                      </p>
                    </div>
                  </div>
                </div>
              )
            ) : singleDocRoot ? (
              hasActiveFilter && matchingLeafCount === 0 ? (
                <div
                  data-testid="doc-view-empty-filter"
                  className="m-2 rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-600"
                >
                  No JSON fields match the current filter.
                </div>
              ) : (
                <div className="space-y-0.5">{renderSingleNode(singleDocRoot)}</div>
              )
            ) : (
              <div
                data-testid="document-view-empty-single"
                className="m-2 rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-600"
              >
                No sampled JSON rows were captured for Single view. Switch to Hybrid view or add
                manual JSONPath rules.
              </div>
            )}

            {/* Custom / Manual rules not in the discovered tree */}
            {customRules.length > 0 && (
              <div className="mt-3 border-t border-slate-200 pt-2.5">
                <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Manual JSONPath rules
                </p>
                <div className="space-y-0.5">
                  {customRules.map(({ rule, index }) => {
                    const isSelected = selectedManualRuleIndex === index;
                    return (
                      <button
                        key={`manual-${index}`}
                        type="button"
                        aria-current={isSelected ? 'true' : undefined}
                        data-testid={`doc-manual-rule-${index}`}
                        onClick={() => {
                          setSelectedManualRuleIndex(index);
                          setSelectedPath(rule.path);
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                          isSelected
                            ? 'bg-emerald-50 text-slate-950 ring-1 ring-emerald-300'
                            : 'text-slate-800 hover:bg-slate-100'
                        }`}
                      >
                        <span className="truncate font-mono font-medium">
                          {rule.path || '(empty path)'}
                        </span>
                        <span className="shrink-0 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-900">
                          {formatColumnAction(rule.action)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 2. Middle Pane: Field Inspector */}
        <ScrollableRegion
          axis="y"
          ariaLabelledBy={inspectorHeadingId}
          data-testid="doc-view-inspector"
          className={`flex min-h-0 w-full shrink-0 flex-col bg-white p-4 ${
            livePreview ? 'lg:w-[28%]' : 'lg:w-[46%]'
          }`}
        >
          <div className="mb-4 flex items-center justify-between border-b border-slate-200 pb-3">
            <h3 id={inspectorHeadingId} className="text-sm font-semibold text-slate-950">
              Field Inspector
            </h3>
            <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              Rule config
            </span>
          </div>

          {inspectedPath || isManualPathSelection ? (
            <div className="space-y-4">
              {/* JSONPath display / manual input */}
              <div>
                {isManualPathSelection && inspectedRuleIndex >= 0 ? (
                  <FormField
                    id={manualPathInputId}
                    label="JSONPath"
                    labelClassName="mb-1.5 text-slate-600"
                    error={manualPathError}
                    errorLive="polite"
                  >
                    {(controlProps) => (
                      <TextInput
                        {...controlProps}
                        disabled={!editable}
                        value={inspectedPath}
                        placeholder="$.patient.ssn"
                        onChange={(e) => {
                          const nextPath = e.target.value;
                          handlePatchInspectedRule({ path: nextPath });
                          setSelectedPath(nextPath);
                        }}
                        className="w-full rounded-lg bg-white px-3 py-2 font-mono text-xs"
                      />
                    )}
                  </FormField>
                ) : (
                  <>
                    <p className="mb-1.5 text-xs font-medium text-slate-600">JSONPath</p>
                    <div
                      data-testid="inspector-jsonpath"
                      className="select-all rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900"
                    >
                      {inspectedPath}
                    </div>
                  </>
                )}

                {inspectedNode && (
                  <p data-testid="inspector-occurrence" className="mt-1.5 text-xs text-slate-500">
                    {formatFrequencyPct(inspectedNode.frequency)} of sampled rows
                    {inspectedNode.sensitivity_hint ? (
                      <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-900">
                        {formatClassificationLabel(inspectedNode.sensitivity_hint)}
                      </span>
                    ) : null}
                  </p>
                )}

                {inspectedNode &&
                  inspectedNode.masked_samples &&
                  inspectedNode.masked_samples.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {inspectedNode.masked_samples.map((sample) => (
                        <span
                          key={sample}
                          className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-600"
                        >
                          {sample}
                        </span>
                      ))}
                    </div>
                  )}
              </div>

              {/* Inherited wildcard / recursive-descent rule banner */}
              {inheritedMatch && inspectedRule === null && (
                <div
                  data-testid="inspector-inherited-banner"
                  className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3"
                >
                  <div className="flex items-start gap-2">
                    <Info className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
                    <div className="min-w-0 space-y-0.5 text-xs">
                      <p className="font-medium text-slate-900">
                        Inherited from wildcard rule{' '}
                        <code className="font-mono text-[11px] font-semibold">
                          {inheritedMatch.sourcePattern}
                        </code>
                      </p>
                      <p className="text-slate-600">
                        Active transform:{' '}
                        <span className="font-semibold text-emerald-900">
                          {formatColumnAction(inheritedMatch.rule.action)}
                        </span>
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <OutlinedButton
                      type="button"
                      size="sm"
                      data-testid="inspector-edit-wildcard-rule"
                      onClick={handleEditWildcardRule}
                    >
                      Edit wildcard rule
                    </OutlinedButton>
                    {editable && (
                      <OutlinedButton
                        type="button"
                        size="sm"
                        data-testid="inspector-create-field-override"
                        disabled={isAtMaxPathRules}
                        disabledReason={
                          isAtMaxPathRules
                            ? `Maximum of ${MAX_PATH_RULES} JSONPath rules reached`
                            : undefined
                        }
                        onClick={handleCreateFieldOverride}
                      >
                        Create field override
                      </OutlinedButton>
                    )}
                  </div>
                </div>
              )}

              {/* Leaf transform selector */}
              <div>
                <label
                  htmlFor={transformSelectId}
                  className="mb-1.5 block text-xs font-medium text-slate-600"
                >
                  Leaf transform
                </label>
                <Select
                  ref={transformSelectRef}
                  id={transformSelectId}
                  data-testid="inspector-transform-select"
                  disabled={!editable || (inspectedRule === null && isAtMaxPathRules)}
                  aria-invalid={hasInspectedActionError || undefined}
                  aria-describedby={hasInspectedActionError ? blockedWarningId : undefined}
                  value={
                    inspectedRule
                      ? inspectedRule.action
                      : inheritedMatch
                        ? inheritedMatch.rule.action
                        : 'unmasked'
                  }
                  onChange={(e) => handleSelectLeafTransform(e.target.value)}
                  className="h-9 w-full rounded-lg bg-white px-3 text-xs"
                >
                  <option value="unmasked" disabled={inheritedMatch !== null}>
                    Unmasked
                  </option>
                  {activeUnsupportedAction !== null && (
                    <option value={activeUnsupportedAction} disabled>
                      {formatColumnAction(activeUnsupportedAction)} (not supported in composite
                      rules)
                    </option>
                  )}
                  {COMPOSITE_LEAF_ACTIONS.map((leaf) => {
                    const disabledOption = !allowedLowerEnvLeafActionSet.has(leaf);
                    return (
                      <option key={leaf} value={leaf} disabled={disabledOption}>
                        {formatColumnAction(leaf)}
                        {disabledOption ? ' (blocked in lower-env)' : ''}
                      </option>
                    );
                  })}
                </Select>
              </div>

              {/* Unsupported composite action or lower-env blocked action guardrail warning */}
              {activeUnsupportedAction !== null ? (
                <p
                  id={blockedWarningId}
                  role="alert"
                  data-testid="inspector-blocked-action-warning"
                  className="flex items-start gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-900"
                >
                  <TriangleExclamationPoint
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
                    aria-hidden="true"
                  />
                  <span>
                    Leaf action{' '}
                    <span className="font-medium">
                      {formatColumnAction(activeUnsupportedAction)}
                    </span>{' '}
                    is not supported inside JSON mask rules. Choose a supported composite leaf
                    action before applying.
                  </span>
                </p>
              ) : inspectedRule && isInspectedActionBlocked ? (
                <p
                  id={blockedWarningId}
                  role="alert"
                  data-testid="inspector-blocked-action-warning"
                  className="flex items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900"
                >
                  <TriangleExclamationPoint
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600"
                    aria-hidden="true"
                  />
                  <span>
                    Leaf action{' '}
                    <span className="font-medium">{formatColumnAction(inspectedRule.action)}</span>{' '}
                    is blocked in <span className="font-mono">lower-env</span> for{' '}
                    <span className="font-medium">{formatClassificationLabel(classification)}</span>{' '}
                    columns. Choose an allowed action before applying.
                  </span>
                </p>
              ) : null}

              {/* Key reference + Leaf transform parameters */}
              {inspectedRule && (
                <div className="space-y-3">
                  {actionSupportsKeyName(
                    inspectedRule.action,
                    inspectedRule.transform_params ?? null,
                  ) && (
                    <KeyReferenceField
                      label="Key reference"
                      emptyOptionLabel={
                        actionRequiresKeyName(inspectedRule.action)
                          ? 'Select key…'
                          : 'Default preview key'
                      }
                      placeholder="patient-key"
                      value={inspectedRule.key_name}
                      tokenizationKeys={tokenizationKeys}
                      canReadKeys={canReadKeys}
                      keysQueryStatus={keysQueryStatus}
                      editable={editable}
                      required={actionRequiresKeyName(inspectedRule.action)}
                      error={editable ? (inspectedLeafValidation?.keyError ?? null) : null}
                      compact
                      showUnregisteredBadge
                      onChange={(nextKey) =>
                        handlePatchInspectedRule({
                          key_name: nextKey?.trim() || undefined,
                        })
                      }
                    />
                  )}

                  <LeafTransformParamsEditor
                    action={inspectedRule.action}
                    params={inspectedRule.transform_params ?? null}
                    editable={editable}
                    maxKeepLast={maxKeepLast}
                    isLowerEnvPhiDirect={isLowerEnvPhiDirect}
                    environment={environment}
                    draftSourceKey={`${draftSourceKey}:doc:${inspectedPath}`}
                    compact
                    onChange={(nextSubParams) =>
                      handlePatchInspectedRule({
                        transform_params: nextSubParams ?? undefined,
                      })
                    }
                  />

                  {editable &&
                    (inspectedLeafValidation?.paramError ??
                      (!actionSupportsKeyName(
                        inspectedRule.action,
                        inspectedRule.transform_params ?? null,
                      )
                        ? inspectedLeafValidation?.keyError
                        : null)) && (
                      <p
                        role="alert"
                        data-testid="inspector-leaf-param-error"
                        className="flex items-start gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-900"
                      >
                        <TriangleExclamationPoint
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
                          aria-hidden="true"
                        />
                        <span>
                          {inspectedLeafValidation?.paramError ?? inspectedLeafValidation?.keyError}
                        </span>
                      </p>
                    )}
                </div>
              )}

              {/* Remove rule action */}
              {editable && inspectedRule && (
                <div className="border-t border-slate-200 pt-3">
                  <button
                    type="button"
                    data-testid="inspector-remove-rule"
                    onClick={handleRemoveInspectedRule}
                    className="text-xs font-medium text-rose-700 hover:underline"
                  >
                    Remove rule
                  </button>
                </div>
              )}

              {draftRules.length === 0 && (
                <p
                  role="alert"
                  className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900"
                >
                  At least one JSONPath rule is required for {formatColumnAction('json_mask')}.
                </p>
              )}

              {hasDuplicateDraftPath && !manualPathError && (
                <p
                  role="alert"
                  data-testid="inspector-duplicate-path-warning"
                  className="rounded-md border border-rose-200 bg-rose-50 px-2.5 py-2 text-[11px] text-rose-900"
                >
                  Duplicate JSONPath rules detected. Remove or rename duplicate paths before
                  applying.
                </p>
              )}

              {(isAtMaxPathRules || exceedsMaxPathRules) && (
                <p
                  role="alert"
                  data-testid="inspector-max-rules-warning"
                  className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900"
                >
                  {exceedsMaxPathRules
                    ? `Too many JSONPath rules (${draftRules.length}/${MAX_PATH_RULES}). Remove rules before applying.`
                    : `Maximum of ${MAX_PATH_RULES} JSONPath rules reached.`}
                </p>
              )}
            </div>
          ) : (
            <p className="text-xs text-slate-500">
              Select a field from the JSON tree or click <strong>Manual path</strong> to configure a
              masking rule.
            </p>
          )}
        </ScrollableRegion>

        {/* 3. Right Pane: Live Masked Preview (Side-by-Side Original vs Transformed) */}
        {livePreview && (
          <div
            data-testid="doc-view-live-preview"
            className="flex min-h-0 w-full shrink-0 flex-col bg-white lg:w-[36%]"
          >
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-slate-200 bg-slate-50 px-4">
              <span className="text-xs font-semibold text-slate-900">Live masked preview</span>
              {sampleDocuments.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="Previous preview row"
                    data-testid="preview-prev-row"
                    onClick={() => stepRow(-1)}
                    className="flex h-6 w-6 items-center justify-center rounded border border-outline bg-white text-slate-600 hover:bg-slate-100"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <span
                    data-testid="preview-row-counter"
                    className="px-1 font-mono text-xs tabular-nums text-slate-800"
                  >
                    Row {safeRowIndex + 1} / {sampleDocuments.length}
                  </span>
                  <button
                    type="button"
                    aria-label="Next preview row"
                    data-testid="preview-next-row"
                    onClick={() => stepRow(1)}
                    className="flex h-6 w-6 items-center justify-center rounded border border-outline bg-white text-slate-600 hover:bg-slate-100"
                  >
                    <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>

            {previewResult ? (
              <ScrollableRegion
                axis="y"
                ariaLabel="Live masked preview"
                className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-slate-200"
              >
                {/* Original masked sample */}
                <div className="flex min-h-0 flex-col p-3.5">
                  <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                    Masked sample (worker-masked)
                  </p>
                  <ScrollableRegion axis="x" ariaLabel="Masked sample JSON">
                    <pre
                      data-testid="preview-original-json"
                      className="whitespace-pre font-mono text-xs leading-5 text-slate-800"
                    >
                      {formattedOriginalPreview}
                    </pre>
                  </ScrollableRegion>
                </div>

                {/* Transformed output */}
                <div className="flex min-h-0 flex-col p-3.5">
                  <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-700">
                    Transformed output ({draftRules.length}{' '}
                    {draftRules.length === 1 ? 'rule' : 'rules'})
                  </p>
                  {previewResult.unsupportedRules.length > 0 && (
                    <p
                      role="alert"
                      data-testid="preview-unsupported-action-warning"
                      className="mb-2 flex items-start gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-900"
                    >
                      <TriangleExclamationPoint
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
                        aria-hidden="true"
                      />
                      <span>
                        Preview skipped for{' '}
                        {previewResult.unsupportedRules.length === 1
                          ? '1 rule'
                          : `${previewResult.unsupportedRules.length} rules`}{' '}
                        using unsupported nested action{' '}
                        <span className="font-mono">
                          {Array.from(
                            new Set(previewResult.unsupportedRules.map((r) => r.action)),
                          ).join(', ')}
                        </span>
                        . Replace with a supported composite leaf action before applying.
                      </span>
                    </p>
                  )}
                  <ScrollableRegion axis="x" ariaLabel="Transformed output JSON">
                    <pre
                      data-testid="preview-transformed-json"
                      className="whitespace-pre font-mono text-xs leading-5 text-slate-800"
                    >
                      {formattedTransformedPreview}
                    </pre>
                  </ScrollableRegion>
                </div>
              </ScrollableRegion>
            ) : (
              <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-slate-500">
                No masked JSON sample rows are available for this column yet. Run snapshot discovery
                to enable live document preview.
              </div>
            )}
          </div>
        )}
      </div>
      <LiveStatusRegion
        message={statusAnnouncement}
        tone="neutral"
        variant="inline"
        testId="doc-view-live-status"
        className="sr-only"
      />
    </ModalDialog>
  );
}
