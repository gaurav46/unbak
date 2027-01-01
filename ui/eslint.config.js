import { defineConfig, globalIgnores } from 'eslint/config';
import js from '@eslint/js';
import globals from 'globals';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';
import prettierConfig from 'eslint-config-prettier';

const NO_RAW_OVERFLOW_X_AUTO_RULES = [
  {
    selector: 'JSXAttribute[name.name="className"] Literal[value=/\\boverflow-x-auto\\b/]',
    message:
      'Use <ScrollableRegion axis="x" ariaLabel="..."> from src/components/ScrollableRegion.tsx instead of raw overflow-x-auto so keyboard users can focus and scroll overflowing content (WCAG 2.2 SC 2.1.1).',
  },
  {
    selector:
      'JSXAttribute[name.name="className"] TemplateElement[value.raw=/\\boverflow-x-auto\\b/]',
    message:
      'Use <ScrollableRegion axis="x" ariaLabel="..."> from src/components/ScrollableRegion.tsx instead of raw overflow-x-auto so keyboard users can focus and scroll overflowing content (WCAG 2.2 SC 2.1.1).',
  },
];

const NO_LABEL_ARIA_LABEL_RULE = {
  selector:
    'JSXElement[openingElement.name.name="label"] JSXOpeningElement[name.name=/^(TextInput|Select|TextArea|Checkbox)$/] > JSXAttribute[name.name="aria-label"]',
  message:
    'Do not set aria-label on TextInput, Select, TextArea, or Checkbox inside <label>; let the visible <label> text compute the accessible name and use FormField/aria-describedby for extra context (WCAG 2.2 SC 2.5.3).',
};

const NO_STATIC_PENDING_ARIA_LABEL_RULES = [
  {
    selector:
      'JSXOpeningElement[name.name="ActionButton"]:has(JSXAttribute[name.name="pendingLabel"]):not(:has(JSXAttribute[name.name="pendingAriaLabel"])) > JSXAttribute[name.name="aria-label"]:matches([value.type="Literal"], [value.expression.type="Identifier"], [value.expression.type="Literal"], [value.expression.type="TemplateLiteral"], [value.expression.type="MemberExpression"])',
    message:
      'Pass `pendingAriaLabel` on ActionButton whenever both `pendingLabel` and a static `aria-label` are set so the accessible name stays in sync with the visible pending label (WCAG 2.2 SC 2.5.3).',
  },
  {
    selector:
      'JSXOpeningElement[name.name="InlineConfirmAction"]:has(JSXAttribute[name.name="confirmPendingLabel"]):not(:has(JSXAttribute[name.name="confirmPendingAriaLabel"])) > JSXAttribute[name.name="confirmAriaLabel"]:matches([value.type="Literal"], [value.expression.type="Identifier"], [value.expression.type="Literal"], [value.expression.type="TemplateLiteral"], [value.expression.type="MemberExpression"])',
    message:
      'Pass `confirmPendingAriaLabel` on InlineConfirmAction whenever both `confirmPendingLabel` and a static `confirmAriaLabel` are set so the accessible name stays in sync with the visible pending label (WCAG 2.2 SC 2.5.3).',
  },
];

const CLASS_NAME_ATTR_SELECTOR =
  'JSXAttribute[name.name=/^(?:className|[a-z][A-Za-z0-9]*ClassName)$/]';

const UNMAPPED_TAILWIND_PALETTE_REGEX =
  '\\b(?:bg|text|border(?:-[trblxyse])?|ring(?:-offset)?|outline|fill|stroke|from|via|to|divide|accent|caret|decoration|placeholder|shadow|inset-(?:ring|shadow))-(?:red|orange|yellow|lime|green|teal|cyan|blue|purple|fuchsia|pink|gray|zinc|neutral|stone)-(?:50|100|200|300|400|500|600|700|800|900|950)\\b';

const UNMAPPED_TAILWIND_PALETTE_MESSAGE =
  'Use a dark-mode-mapped Tailwind palette (slate, indigo, emerald, amber, rose, sky, violet) or a semantic --md-* token from src/index.css instead of an unmapped Tailwind color utility.';

const UNMAPPED_BG_BLACK_REGEX = '(?:^|[\\s:])bg-black(?:[/]\\S+)?(?=$|\\s)';

const UNMAPPED_BG_BLACK_MESSAGE =
  'Do not use unmapped bg-black or bg-black/* utilities; src/index.css does not remap black for dark mode. Use dark-safe bg-slate-900/* for subtle hover tints or bg-scrim/* for modal/drawer backdrops.';

const NO_UNMAPPED_TAILWIND_PALETTE_RULES = [
  {
    selector: `JSXAttribute[name.name="className"] Literal[value=/${UNMAPPED_TAILWIND_PALETTE_REGEX}/]`,
    message: UNMAPPED_TAILWIND_PALETTE_MESSAGE,
  },
  {
    selector: `JSXAttribute[name.name="className"] TemplateElement[value.raw=/${UNMAPPED_TAILWIND_PALETTE_REGEX}/]`,
    message: UNMAPPED_TAILWIND_PALETTE_MESSAGE,
  },
  {
    selector: `${CLASS_NAME_ATTR_SELECTOR} Literal[value=/${UNMAPPED_BG_BLACK_REGEX}/]`,
    message: UNMAPPED_BG_BLACK_MESSAGE,
  },
  {
    selector: `${CLASS_NAME_ATTR_SELECTOR} TemplateElement[value.raw=/${UNMAPPED_BG_BLACK_REGEX}/]`,
    message: UNMAPPED_BG_BLACK_MESSAGE,
  },
];

const DARK_REMAPPED_PALETTE_REGEX =
  '\\bdark:(?:[a-z0-9_-]+:)*(?:bg|text|border(?:-[trblxyse])?|ring(?:-offset)?|outline|fill|stroke|from|via|to|divide|accent|caret|decoration|placeholder|shadow|inset-(?:ring|shadow))-(?:(?:slate|indigo|emerald|amber|rose|sky|violet)-(?:50|100|200|300|400|500|600|700|800|900|950)|white)\\b';

const DARK_REMAPPED_PALETTE_MESSAGE =
  'Do not add dark: variants to remapped Tailwind palettes (slate, indigo, emerald, amber, rose, sky, violet, white); src/index.css already inverts these tokens under data-theme="dark", so dark: overrides double-invert colors and break WCAG contrast.';

const NO_DARK_REMAPPED_PALETTE_RULES = [
  {
    selector: `JSXAttribute[name.name="className"] Literal[value=/${DARK_REMAPPED_PALETTE_REGEX}/]`,
    message: DARK_REMAPPED_PALETTE_MESSAGE,
  },
  {
    selector: `JSXAttribute[name.name="className"] TemplateElement[value.raw=/${DARK_REMAPPED_PALETTE_REGEX}/]`,
    message: DARK_REMAPPED_PALETTE_MESSAGE,
  },
];

// Join legacy utility tokens at runtime so Tailwind CSS v4's static content
// scanner does not emit deprecated utility rules from this ESLint config.
const legacyToken = (...parts) => parts.join('-');

const LEGACY_BREAK_WORDS = legacyToken('break', 'words');
const LEGACY_OVERFLOW_WRAP_ANYWHERE = `[${legacyToken('overflow', 'wrap')}:anywhere]`;
const LEGACY_BG_GRADIENT = legacyToken('bg', 'gradient', 'to');
const LEGACY_FLEX_GROW = legacyToken('flex', 'grow');
const LEGACY_FLEX_SHRINK = legacyToken('flex', 'shrink');
const LEGACY_OVERFLOW_ELLIPSIS = legacyToken('overflow', 'ellipsis');
const LEGACY_DECORATION_SLICE = legacyToken('decoration', 'slice');
const LEGACY_DECORATION_CLONE = legacyToken('decoration', 'clone');
const LEGACY_ORDER_NONE = legacyToken('order', 'none');
const LEGACY_OUTLINE_NONE = legacyToken('outline', 'none');

const LEGACY_TAILWIND_V3_UTILITIES = [
  {
    pattern: LEGACY_BREAK_WORDS,
    message: `Use Tailwind CSS v4 \`wrap-break-word\` (or \`wrap-anywhere\` for unbroken tokens) instead of deprecated \`${LEGACY_BREAK_WORDS}\`.`,
  },
  {
    pattern: `\\[${legacyToken('overflow', 'wrap')}:anywhere\\]`,
    message: `Use Tailwind CSS v4 \`wrap-anywhere\` instead of arbitrary \`${LEGACY_OVERFLOW_WRAP_ANYWHERE}\`.`,
  },
  {
    pattern: `${LEGACY_BG_GRADIENT}-(?:t|tr|r|br|b|bl|l|tl)`,
    message: `Use Tailwind CSS v4 \`bg-linear-to-*\` instead of deprecated \`${LEGACY_BG_GRADIENT}-*\`.`,
  },
  {
    pattern: `${LEGACY_FLEX_GROW}(?:-0)?`,
    message: `Use Tailwind CSS v4 \`grow\` / \`grow-0\` instead of deprecated \`${LEGACY_FLEX_GROW}\` / \`${LEGACY_FLEX_GROW}-0\`.`,
  },
  {
    pattern: `${LEGACY_FLEX_SHRINK}(?:-0)?`,
    message: `Use Tailwind CSS v4 \`shrink\` / \`shrink-0\` instead of deprecated \`${LEGACY_FLEX_SHRINK}\` / \`${LEGACY_FLEX_SHRINK}-0\`.`,
  },
  {
    pattern: LEGACY_OVERFLOW_ELLIPSIS,
    message: `Use Tailwind CSS v4 \`text-ellipsis\` instead of deprecated \`${LEGACY_OVERFLOW_ELLIPSIS}\`.`,
  },
  {
    pattern: `${legacyToken('decoration', '(?:slice|clone)')}`,
    message: `Use Tailwind CSS v4 \`box-decoration-slice\` / \`box-decoration-clone\` instead of deprecated \`${LEGACY_DECORATION_SLICE}\` / \`${LEGACY_DECORATION_CLONE}\`.`,
  },
  {
    pattern: LEGACY_ORDER_NONE,
    message: `Use Tailwind CSS v4 \`order-0\` instead of deprecated \`${LEGACY_ORDER_NONE}\`.`,
  },
  {
    pattern: LEGACY_OUTLINE_NONE,
    message: `Use Tailwind CSS v4 \`outline-hidden\` instead of deprecated \`${LEGACY_OUTLINE_NONE}\` so forced-colors focus outlines remain visible.`,
  },
];

const NO_LEGACY_TAILWIND_V3_UTILITY_RULES = LEGACY_TAILWIND_V3_UTILITIES.flatMap(
  ({ pattern, message }) => {
    const regex = `(?:^|[\\s:])${pattern}(?=$|\\s)`;
    return [
      {
        selector: `${CLASS_NAME_ATTR_SELECTOR} Literal[value=/${regex}/]`,
        message,
      },
      {
        selector: `${CLASS_NAME_ATTR_SELECTOR} TemplateElement[value.raw=/${regex}/]`,
        message,
      },
    ];
  },
);

const NO_UNCONDITIONAL_ARIA_CONTROLS_RULE = {
  selector:
    'JSXOpeningElement:has(JSXAttribute[name.name=/^(aria-expanded|aria-selected)$/]) > JSXAttribute[name.name="aria-controls"]:matches([value.type="Literal"], [value.expression.type="Identifier"], [value.expression.type="Literal"], [value.expression.type="TemplateLiteral"])',
  message:
    'Omit aria-controls when the controlled panel is unmounted (e.g. aria-controls={open ? panelId : undefined}) or use InlineDisclosure / useDisclosureFocus / useDisclosureProps so assistive technologies never see a dangling ID reference (WCAG 2.2 SC 4.1.2).',
};

const NO_ARIA_EXPANDED_WITHOUT_CONTROLS_RULE = {
  selector:
    'JSXOpeningElement:has(> JSXAttribute[name.name="aria-expanded"]):not(:has(> JSXAttribute[name.name="aria-controls"])):not(:has(> JSXSpreadAttribute))',
  message:
    'Elements with aria-expanded must also provide conditional aria-controls (e.g. aria-controls={open ? panelId : undefined}) or spread props from useDisclosureProps / useDisclosureFocus / InlineDisclosure so assistive technologies can locate the controlled content (WCAG 2.2 SC 4.1.2 & 1.3.1).',
};

const NO_BARE_FOCUS_OUTLINE_NONE_ON_PROGRAMMATIC_TARGET_RULE = {
  selector: `JSXOpeningElement:has(JSXAttribute[name.name="tabIndex"]:matches([value.type="Literal"][value.value="-1"], [value.expression.type="UnaryExpression"][value.expression.operator="-"][value.expression.argument.value=1])) > JSXAttribute[name.name="className"]:has(Literal[value=/\\bfocus:(?:${LEGACY_OUTLINE_NONE}|outline-hidden)\\b/], TemplateElement[value.raw=/\\bfocus:(?:${LEGACY_OUTLINE_NONE}|outline-hidden)\\b/]):not(:has(Literal[value=/\\bfocus-visible:(?:outline|ring)/], TemplateElement[value.raw=/\\bfocus-visible:(?:outline|ring)/]))`,
  message: `Do not use bare focus:outline-hidden (or focus:${LEGACY_OUTLINE_NONE}) on a tabIndex={-1} element without a focus-visible outline or ring fallback; use the focus-ring-visible utility so keyboard programmatic focus remains visible (WCAG 2.2 SC 2.4.7).`,
};

const LOW_OPACITY_FOCUS_RING_REGEX =
  '(?:^|[\\s:])(?:focus|focus-visible|focus-within):!?(?:inset-)?ring-[a-zA-Z0-9_\\-[\\]().,#]+[/](?:(?:[0-3]?[0-9]|40)|\\[(?:0?\\.(?:[0-3]\\d*|40*)|(?:[0-3]?[0-9]|40)%)\\])(?=$|\\s|!)';

const LOW_OPACITY_FOCUS_RING_MESSAGE =
  'Do not use low-opacity (<= 40%) focus, focus-visible, or focus-within ring utilities (e.g. focus:ring-*/20, focus-within:ring-*/25); translucent focus rings fail WCAG 2.2 SC 1.4.11 (>= 3:1) and SC 2.4.7. Use the global :focus-visible solid outline, the focus-ring-visible utility, or solid focus-within:outline-2 focus-within:outline-offset-2 instead.';

const NO_LOW_OPACITY_FOCUS_RING_RULES = [
  {
    selector: `${CLASS_NAME_ATTR_SELECTOR} Literal[value=/${LOW_OPACITY_FOCUS_RING_REGEX}/]`,
    message: LOW_OPACITY_FOCUS_RING_MESSAGE,
  },
  {
    selector: `${CLASS_NAME_ATTR_SELECTOR} TemplateElement[value.raw=/${LOW_OPACITY_FOCUS_RING_REGEX}/]`,
    message: LOW_OPACITY_FOCUS_RING_MESSAGE,
  },
];

const NO_LEGACY_LAST_ELEMENT_INDEXING_RULE = {
  selector:
    'MemberExpression[computed=true][property.type="BinaryExpression"][property.operator="-"][property.left.type="MemberExpression"][property.left.computed=false][property.left.property.name="length"][property.right.type="Literal"][property.right.value=1]:not(AssignmentExpression > .left):not(UpdateExpression > .argument):not(UnaryExpression[operator="delete"] > .argument)',
  message: 'Use .at(-1) instead of arr[arr.length - 1] for read-only last-element indexing.',
};

const BUTTON_PRIMITIVE_CLASSNAME_SELECTOR =
  'JSXOpeningElement[name.name=/^(OutlinedButton|ActionButton)$/] > JSXAttribute[name.name="className"]';

const BUTTON_PRIMITIVE_FORBIDDEN_CLASSES = [
  {
    pattern: '(?:^|[\\s:])rounded(?:-[a-z0-9[\\]_./-]+)?(?=$|\\s)',
    message:
      'Do not pass ad-hoc corner radius classes (`rounded-*`) to OutlinedButton or ActionButton; both primitives enforce the canonical Material 3 pill (`rounded-full`) shape.',
  },
  {
    pattern: '(?:^|[\\s:])p[xytrblse]?-(?:\\d+(?:\\.\\d+)?|\\[[^\\]]+\\]|px)(?=$|\\s)',
    message:
      'Do not pass ad-hoc padding classes (`p-*`, `px-*`, `py-*`, etc.) to OutlinedButton or ActionButton; use the typed `size` ("sm" | "md" | "lg") or `iconOnly` prop instead.',
  },
  {
    pattern:
      '(?:^|[\\s:])font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black|\\[[^\\]]+\\])(?=$|\\s)',
    message:
      'Do not pass ad-hoc font-weight classes (`font-*`) to OutlinedButton or ActionButton; both primitives standardize on `font-medium`.',
  },
];

const NO_BUTTON_PRIMITIVE_STYLE_OVERRIDE_RULES = BUTTON_PRIMITIVE_FORBIDDEN_CLASSES.flatMap(
  ({ pattern, message }) => [
    {
      selector: `${BUTTON_PRIMITIVE_CLASSNAME_SELECTOR} Literal[value=/${pattern}/]`,
      message,
    },
    {
      selector: `${BUTTON_PRIMITIVE_CLASSNAME_SELECTOR} TemplateElement[value.raw=/${pattern}/]`,
      message,
    },
  ],
);

const LEGACY_LUCIDE_ICON_ALIASES = [
  ['AlertCircle', 'CircleExclamationPoint'],
  ['AlertTriangle', 'TriangleExclamationPoint'],
  ['ArchiveRestore', 'ArchiveArrowUp'],
  ['BarChart3', 'ChartColumn'],
  ['CheckCircle2', 'CircleCheck'],
  ['CheckSquare', 'SquareCheckBig'],
  ['Code2', 'CodeXml'],
  ['Edit3', 'PenLine'],
  ['FileCheck2', 'FileCheckCorner'],
  ['FileJson', 'FileBraces'],
  ['FilePlus2', 'FilePlusCorner'],
  ['FileWarning', 'FileExclamationPoint'],
  ['Filter', 'Funnel'],
  ['FilterX', 'FunnelX'],
  ['History', 'RotateCcwClock'],
  ['Link2', 'LinkHorizontal'],
  ['Loader2', 'LoaderCircle'],
  ['MinusCircle', 'CircleMinus'],
  ['MoreVertical', 'EllipsisVertical'],
  ['PauseCircle', 'CirclePause'],
  ['PlayCircle', 'CirclePlay'],
  ['PlusCircle', 'CirclePlus'],
  ['ShieldAlert', 'ShieldExclamationPoint'],
  ['Trash2', 'Trash'],
  ['XCircle', 'CircleX'],
];

const NO_LEGACY_LUCIDE_ICON_ALIAS_PATHS = LEGACY_LUCIDE_ICON_ALIASES.map(([alias, canonical]) => ({
  name: 'lucide-react',
  importNames: [alias],
  message: `Use canonical \`${canonical}\` from \`lucide-react\` instead of deprecated alias \`${alias}\`.`,
}));

const NO_DEPRECATED_REACT_IMPORT_PATHS = [
  {
    name: 'react',
    importNames: ['FormEvent'],
    message: 'Use `SubmitEvent<HTMLFormElement>` from `react` instead of deprecated `FormEvent`.',
  },
];

const ACTION_BUTTON_PENDING_IDENTIFIERS = [
  'pending',
  'isPending',
  'saving',
  'isSaving',
  'submitting',
  'isSubmitting',
  'loading',
  'isLoading',
  'deleting',
  'isDeleting',
  'retrying',
  'isRetrying',
  'isRetryPending',
  'isRetryFailedPending',
  'busy',
  'isBusy',
];

const ACTION_BUTTON_REDUNDANT_DISABLED_PENDING_MESSAGE =
  'Do not pass the same pending/busy identifier to both `disabled` and `pending` on ActionButton; `pending` already soft-disables the button while preserving keyboard focus (WCAG 2.2 SC 2.4.3). Pass only non-pending preconditions or sibling-exclusion guards to `disabled`.';

const NO_ACTION_BUTTON_REDUNDANT_DISABLED_PENDING_RULES = ACTION_BUTTON_PENDING_IDENTIFIERS.map(
  (id) => ({
    selector: `JSXOpeningElement[name.name="ActionButton"]:has(JSXAttribute[name.name="pending"] Identifier[name="${id}"]):has(JSXAttribute[name.name="disabled"]:matches([value.expression.type="Identifier"][value.expression.name="${id}"], :has(LogicalExpression[operator="||"]:matches([left.type="Identifier"][left.name="${id}"], [right.type="Identifier"][right.name="${id}"]))))`,
    message: ACTION_BUTTON_REDUNDANT_DISABLED_PENDING_MESSAGE,
  }),
);

const NO_DISABLED_TITLE_WITHOUT_REASON_RULE = {
  selector:
    'JSXOpeningElement[name.name=/^(ActionButton|OutlinedButton|SoftDisabledButton|Switch)$/]:has(> JSXAttribute[name.name="disabled"]):has(> JSXAttribute[name.name="title"]):not(:has(> JSXAttribute[name.name="disabledReason"]))',
  message:
    'Pass `disabledReason` instead of `title` alongside `disabled` on ActionButton, OutlinedButton, SoftDisabledButton, and Switch so disabled controls remain keyboard-focusable with aria-disabled="true" and an accessible aria-describedby tooltip (WCAG 2.2 SC 2.1.1, SC 1.3.1, SC 4.1.2).',
};

const NO_RAW_BUTTON_DISABLED_TITLE_RULE = {
  selector:
    'JSXOpeningElement[name.name="button"]:has(> JSXAttribute[name.name="disabled"]):has(> JSXAttribute[name.name="title"])',
  message:
    'Do not combine native `disabled` with a hover-only `title` on a raw `<button>`; use OutlinedButton, ActionButton, or SoftDisabledButton with `disabledReason` so disabled controls remain keyboard-focusable with aria-disabled="true" and a dismissible tooltip (WCAG 2.2 SC 2.1.1 & 1.4.13).',
};

const NO_FORM_CONTROL_DISABLED_TITLE_RULE = {
  selector:
    'JSXOpeningElement[name.name=/^(Checkbox|Select|TextInput|ClearableTextInput|TextArea|input|select|textarea)$/]:has(> JSXAttribute[name.name="disabled"]):has(> JSXAttribute[name.name="title"])',
  message:
    'Do not combine native `disabled` with a hover-only `title` on Checkbox, Select, TextInput, ClearableTextInput, TextArea, <input>, <select>, or <textarea>; render persistent inline helper text or an adjacent <DetailPopover> linked with `aria-describedby` so keyboard, screen reader, and touch users can read why the control is disabled (WCAG 2.2 SC 2.1.1 & 1.4.13).',
};

const FORM_CONTROL_WITHOUT_INVALID_CLASSNAME_SELECTOR =
  'JSXOpeningElement[name.name=/^(TextInput|Select|TextArea)$/]:not(:has(> JSXAttribute[name.name="invalid"])):not(:has(> JSXAttribute[name.name="aria-invalid"])):not(:has(> JSXSpreadAttribute)) > JSXAttribute[name.name="className"]';

const NO_MANUAL_ERROR_BORDER_ON_FORM_CONTROLS_MESSAGE =
  'Do not style validation errors on TextInput, Select, or TextArea with manual `border-rose-600` without `invalid` or `aria-invalid`; wrap the control in `FormField` (spreading `controlProps`) or pass `invalid` / `aria-invalid` so error state is programmatically exposed (WCAG 2.2 SC 1.4.1 & 3.3.1).';

const NO_MANUAL_ERROR_BORDER_ON_FORM_CONTROLS_RULES = [
  {
    selector: `${FORM_CONTROL_WITHOUT_INVALID_CLASSNAME_SELECTOR} Literal[value=/\\bborder-rose-600\\b/]`,
    message: NO_MANUAL_ERROR_BORDER_ON_FORM_CONTROLS_MESSAGE,
  },
  {
    selector: `${FORM_CONTROL_WITHOUT_INVALID_CLASSNAME_SELECTOR} TemplateElement[value.raw=/\\bborder-rose-600\\b/]`,
    message: NO_MANUAL_ERROR_BORDER_ON_FORM_CONTROLS_MESSAGE,
  },
];

const INTERACTIVE_CONTROL_CLASSNAME_SELECTOR =
  ':matches(JSXOpeningElement[name.name=/^(a|input|select|textarea|button|TextInput|ClearableTextInput|Select|TextArea|OutlinedButton|SoftDisabledButton|ActionButton|CompactPillButton)$/] > JSXAttribute[name.name="className"], JSXOpeningElement[name.name="DetailPopover"] > JSXAttribute[name.name="triggerClassName"])';

const PRESSED_BUTTON_WRAPPER_CLASSNAME_SELECTOR =
  'JSXElement[openingElement.name.name="div"]:has(> .children[openingElement.name.name="button"]:has(> JSXOpeningElement:has(> JSXAttribute[name.name="aria-pressed"]))) > JSXOpeningElement > JSXAttribute[name.name="className"]';

const LOW_CONTRAST_BORDER_REGEX =
  '(?:^|\\s)!?(?:border-(?:outline-variant|slate-[23]00|indigo-[234]00|emerald-[23]00|amber-[23]00|rose-[23]00|sky-[23]00|violet-200)|ring-(?:indigo|slate)-200)(?:\\x2f\\d+)?!?(?=$|\\s)';

const NO_LOW_CONTRAST_BORDER_ON_INTERACTIVE_CONTROLS_MESSAGE =
  'Do not use low-contrast border or ring tokens (`border-slate-300`, `border-outline-variant`, `border-slate-200`, `border-indigo-200/300/400`, `border-sky-200/300`, `border-violet-200`, `border-emerald-200/300`, `border-amber-200/300`, `border-rose-200/300`, `ring-indigo-200`, `ring-slate-200`, < 3:1) on interactive controls or pressed-button wrappers; use shared FormControls primitives defaults, `border-outline` (--md-outline, >= 3:1), or compliant semantic tokens (`border-primary`, `border-sky-600`, `border-violet-600`, `border-emerald-600`, `border-amber-600`, `border-rose-600`, `ring-outline`, `ring-primary`) instead (WCAG 2.2 SC 1.4.11).';

const NO_LOW_CONTRAST_BORDER_ON_INTERACTIVE_CONTROLS_RULES = [
  {
    selector: `${INTERACTIVE_CONTROL_CLASSNAME_SELECTOR} Literal[value=/${LOW_CONTRAST_BORDER_REGEX}/]`,
    message: NO_LOW_CONTRAST_BORDER_ON_INTERACTIVE_CONTROLS_MESSAGE,
  },
  {
    selector: `${INTERACTIVE_CONTROL_CLASSNAME_SELECTOR} TemplateElement[value.raw=/${LOW_CONTRAST_BORDER_REGEX}/]`,
    message: NO_LOW_CONTRAST_BORDER_ON_INTERACTIVE_CONTROLS_MESSAGE,
  },
  {
    selector: `${PRESSED_BUTTON_WRAPPER_CLASSNAME_SELECTOR} Literal[value=/${LOW_CONTRAST_BORDER_REGEX}/]`,
    message: NO_LOW_CONTRAST_BORDER_ON_INTERACTIVE_CONTROLS_MESSAGE,
  },
  {
    selector: `${PRESSED_BUTTON_WRAPPER_CLASSNAME_SELECTOR} TemplateElement[value.raw=/${LOW_CONTRAST_BORDER_REGEX}/]`,
    message: NO_LOW_CONTRAST_BORDER_ON_INTERACTIVE_CONTROLS_MESSAGE,
  },
];

const RAW_PRIMARY_BUTTON_CLASSNAME_SELECTOR =
  'JSXOpeningElement[name.name="button"]:not(:has(JSXAttribute[name.name=/^(aria-pressed|aria-current)$/])):not(:has(JSXAttribute[name.name="role"][value.value=/^(tab|switch|option|menuitem|radio)$/])) > JSXAttribute[name.name="className"]';

const RAW_PRIMARY_BUTTON_BG_REGEX = '(?:^|[\\s:])bg-(?:primary|indigo-600)(?=$|\\s)';

const RAW_PRIMARY_BUTTON_MESSAGE =
  'Use ActionButton (tone="primary") from src/components/FormControls.tsx instead of styling a raw <button> with bg-primary or bg-indigo-600.';

const NO_RAW_PRIMARY_BUTTON_RULES = [
  {
    selector: `${RAW_PRIMARY_BUTTON_CLASSNAME_SELECTOR} Literal[value=/${RAW_PRIMARY_BUTTON_BG_REGEX}/]`,
    message: RAW_PRIMARY_BUTTON_MESSAGE,
  },
  {
    selector: `${RAW_PRIMARY_BUTTON_CLASSNAME_SELECTOR} TemplateElement[value.raw=/${RAW_PRIMARY_BUTTON_BG_REGEX}/]`,
    message: RAW_PRIMARY_BUTTON_MESSAGE,
  },
];

const NO_LEGACY_CONTEXT_PROVIDER_RULE = {
  selector: 'JSXOpeningElement[name.type="JSXMemberExpression"][name.property.name="Provider"]',
  message:
    'Render `<Context value={...}>` directly instead of deprecated React 19 `<Context.Provider value={...}>`.',
};

const NO_DEPRECATED_REACT_FORM_EVENT_RULE = {
  selector: 'TSQualifiedName[left.name="React"][right.name="FormEvent"]',
  message:
    'Use `SubmitEvent<HTMLFormElement>` from `react` instead of deprecated `React.FormEvent`.',
};

const NO_CONDITIONAL_ROLE_STATUS_RULES = [
  {
    selector:
      'LogicalExpression[operator="&&"] > JSXElement > JSXOpeningElement > JSXAttribute[name.name="role"][value.value="status"]',
    message:
      'Do not conditionally mount a role="status" container with `&&`; screen readers often miss the first message on newly mounted polite live regions (WCAG 2.2 SC 4.1.3 / F103). Use persistent <LiveStatusRegion> or <LoadingStatus active={...}> instead.',
  },
  {
    selector:
      'ConditionalExpression > JSXElement > JSXOpeningElement > JSXAttribute[name.name="role"][value.value="status"]',
    message:
      'Do not conditionally mount a role="status" container in a ternary; screen readers often miss the first message on newly mounted polite live regions (WCAG 2.2 SC 4.1.3 / F103). Use persistent <LiveStatusRegion> or <LoadingStatus active={...}> instead.',
  },
  {
    selector:
      'CallExpression[callee.property.name="map"] JSXOpeningElement > JSXAttribute[name.name="role"][value.value="status"]',
    message:
      'Do not dynamically mount a role="status" container inside a .map() callback; screen readers often miss the first message on newly mounted polite live regions (WCAG 2.2 SC 4.1.3 / F103). Use a persistent <LiveStatusRegion> or useLiveAnnounce() instead.',
  },
];

const NO_CONDITIONAL_LOADING_STATUS_RULES = [
  {
    selector:
      'LogicalExpression[operator="&&"] > JSXElement > JSXOpeningElement[name.name="LoadingStatus"]:not(JSXAttribute[name.name="fallback"] *)',
    message:
      'Do not conditionally mount <LoadingStatus> with `&&`; keep <LoadingStatus active={...}> persistently mounted at a fixed tree position so screen readers announce loading transitions (WCAG 2.2 SC 4.1.3 / ARIA22 / F103).',
  },
  {
    selector:
      'ConditionalExpression > JSXElement > JSXOpeningElement[name.name="LoadingStatus"]:not(JSXAttribute[name.name="fallback"] *)',
    message:
      'Do not conditionally mount <LoadingStatus> in a ternary; keep <LoadingStatus active={...}> persistently mounted at a fixed tree position so screen readers announce loading transitions (WCAG 2.2 SC 4.1.3 / ARIA22 / F103).',
  },
];

const NO_BUTTON_INSIDE_ROLE_STATUS_RULE = {
  selector:
    'JSXElement:has(> JSXOpeningElement:has(> JSXAttribute[name.name="role"][value.value="status"])) JSXOpeningElement[name.name=/^(button|OutlinedButton|ActionButton|SoftDisabledButton)$/]',
  message:
    'Do not nest interactive buttons (<button>, <OutlinedButton>, <ActionButton>, <SoftDisabledButton>) inside a role="status" live region; aria-atomic="true" concatenates button labels into screen reader announcements (WCAG 2.2 SC 4.1.2 / 4.1.3). Render action controls outside role="status" (e.g. via LiveStatusRegion action/actionSlot/onDismiss).',
};

const NO_BUTTON_INSIDE_ROLE_ALERT_RULE = {
  selector:
    'JSXElement:has(> JSXOpeningElement:has(> JSXAttribute[name.name="role"][value.value="alert"])) JSXOpeningElement[name.name=/^(button|OutlinedButton|ActionButton|SoftDisabledButton)$/]',
  message:
    'Do not nest interactive buttons (<button>, <OutlinedButton>, <ActionButton>, <SoftDisabledButton>) inside a role="alert" live region; live regions concatenate button labels into screen reader announcements and conflate interactive controls with status messages (WCAG 2.2 SC 4.1.2 / 4.1.3). Render action controls outside role="alert" (e.g. via LiveStatusRegion action/actionSlot/onDismiss).',
};

// Pre-existing alert banners that still nest recovery/retry buttons inside role="alert".
// Keep this list shrinking over time; do not add new files.
const LEGACY_BUTTON_INSIDE_ROLE_ALERT_FILES = [
  'src/components/ApplyDriftToDraftDrawer.tsx',
  'src/components/CreateSecretDialog.tsx',
  'src/components/DialogErrorBoundary.tsx',
  'src/components/ErrorBoundary.tsx',
  'src/components/GlobalCommandPalette.tsx',
  'src/components/GuidedPipelineSetupWizard.tsx',
  'src/components/IncrementalTableModeConfig.tsx',
  'src/components/KekMetadataStatus.tsx',
  'src/components/QueryErrorBanner.tsx',
  'src/components/RemoveSampleDatasetDialog.tsx',
  'src/components/RulePackEditorDrawer.tsx',
  'src/components/SnapshotPicker.tsx',
  'src/components/TokenPasswordSetupScreen.tsx',
  'src/components/TransformPresetDrawer.tsx',
  'src/components/WorkspaceSmtpSection.tsx',
  'src/screens/CatalogColumnPanel.tsx',
  'src/screens/CatalogExplorerScreen.tsx',
  'src/screens/ClassificationQueueScreen.tsx',
  'src/screens/ConnectionsSnapshotsScreen.tsx',
  'src/screens/PipelinesRunsScreen.tsx',
  'src/screens/SecurityAuditScreen.tsx',
  'src/screens/user-management/shared.tsx',
];

const NO_LOADING_STATUS_WITHOUT_ACTIVE_RULE = {
  selector:
    'JSXOpeningElement[name.name="LoadingStatus"]:not(:has(JSXAttribute[name.name="active"])):not(JSXAttribute[name.name="fallback"] *)',
  message:
    'Pass `active={...}` to <LoadingStatus> so the role="status" container stays persistently mounted as an empty sr-only live region while idle (WCAG 2.2 SC 4.1.3 / ARIA22). Omit `active` only inside Suspense fallback boundaries.',
};

const NO_BADGE_SPAN_TITLE_MESSAGE =
  'Do not hide metadata in a hover-only `title` attribute on a non-focusable `rounded-full` badge <span>; render the text inline or use an accessible disclosure/popover so keyboard, screen reader, and touch users can read it (WCAG 2.2 SC 2.1.1 & 1.3.1).';

const NO_BADGE_SPAN_TITLE_RULES = [
  {
    selector:
      'JSXOpeningElement[name.name="span"]:has(> JSXAttribute[name.name="className"]:has(Literal[value=/\\brounded-full\\b/], TemplateElement[value.raw=/\\brounded-full\\b/])):not(:has(> JSXAttribute[name.name="className"]:has(Literal[value=/\\btruncate\\b/], TemplateElement[value.raw=/\\btruncate\\b/]))):not(:has(> JSXAttribute[name.name="role"][value.value=/^(img|group)$/])) > JSXAttribute[name.name="title"]',
    message: NO_BADGE_SPAN_TITLE_MESSAGE,
  },
];

const NO_NON_INTERACTIVE_TITLE_MESSAGE =
  'Do not hide metadata in a hover-only `title` attribute on non-interactive <span>, <div>, <code>, <p>, <td>, <time>, <abbr>, <h1>–<h6>, or non-focusable <span role="group"> elements; render the text inline, expose sr-only context, or use <DetailPopover> from src/components/DetailPopover.tsx so keyboard, screen reader, and touch users can read it (WCAG 2.2 SC 2.1.1 & 1.4.13).';

const NO_NON_INTERACTIVE_TITLE_RULES = [
  {
    selector:
      'JSXOpeningElement[name.name=/^(span|div|code|p|td|time|abbr|h1|h2|h3|h4|h5|h6)$/]:not(:has(> JSXAttribute[name.name="role"][value.value=/^(img|button|link|tab|switch|checkbox|radio|menuitem|option)$/])) > JSXAttribute[name.name="title"]',
    message: NO_NON_INTERACTIVE_TITLE_MESSAGE,
  },
];

const NO_DIRECT_CLIPBOARD_WRITE_RULE = {
  selector:
    'MemberExpression[property.name="writeText"][object.type="MemberExpression"][object.property.name="clipboard"]',
  message:
    'Do not call navigator.clipboard.writeText directly; use <CopyButton> from src/components/FormControls.tsx or useCopyFeedback from src/lib/useCopyFeedback.ts so clipboard actions provide non-HTTPS fallback and live-region announcements (WCAG 2.2 SC 4.1.3).',
};

const NO_UNNAMED_TABLE_RULE = {
  selector:
    'JSXElement[openingElement.name.name="table"]:not(:has(> JSXOpeningElement:has(> JSXAttribute[name.name=/^(aria-label|aria-labelledby)$/]))):not(:has(> JSXOpeningElement:has(> JSXSpreadAttribute))):not(:has(> JSXElement[openingElement.name.name="caption"]))',
  message:
    'Data <table> elements must expose an accessible name via `aria-label`, `aria-labelledby`, or `<caption className="sr-only">` (WCAG 2.2 SC 1.3.1 / H39 / ARIA6 / ARIA16). Avoid repeating the word "table" in the name.',
};

// Pre-existing legacy files with hover-only `title` attributes on non-interactive elements.
// They continue to enforce `NO_BADGE_SPAN_TITLE_RULES`; migrate off this list over time and
// never add new files here.
const LEGACY_NON_INTERACTIVE_TITLE_EXEMPTIONS = [
  'src/screens/CatalogSchemaSidebar.tsx',
  'src/screens/PolicyColumnGrid.tsx',
  'src/components/ActionGuardrailField.tsx',
  'src/components/AppShell.tsx',
  'src/components/ColumnPreviewDrawer.tsx',
  'src/components/ConnectorFormFields.tsx',
  'src/components/RunTimelinePanel.tsx',
  'src/components/SimilarColumnsPopover.tsx',
  'src/components/SubsetCascadeGraph.tsx',
  'src/components/TablePreviewGrid.tsx',
  'src/components/TransformPresetDrawer.tsx',
];

// Pre-existing legacy files outside the five target screens that call
// `navigator.clipboard.writeText` directly. New code must use CopyButton or useCopyFeedback.
const LEGACY_CLIPBOARD_WRITE_EXEMPTIONS = [
  'src/screens/user-management/PendingInvitationsCard.tsx',
  'src/screens/AccountScreen.tsx',
];

function buildRestrictedSyntaxRules({
  includeRawOverflowXAuto = true,
  includeRawPrimaryButton = true,
  includeRawButtonDisabledTitle = true,
  includeFormControlDisabledTitle = true,
  includeUnconditionalAriaControls = true,
  includeAriaExpandedWithoutControls = true,
  includeConditionalLoadingStatus = true,
  includeLoadingStatusWithoutActive = true,
  includeButtonInsideRoleStatus = true,
  includeButtonInsideRoleAlert = true,
  broadenNonInteractiveTitle = false,
  forbidDirectClipboardWrite = false,
} = {}) {
  return [
    'error',
    ...(includeRawOverflowXAuto ? NO_RAW_OVERFLOW_X_AUTO_RULES : []),
    ...NO_UNMAPPED_TAILWIND_PALETTE_RULES,
    ...NO_DARK_REMAPPED_PALETTE_RULES,
    ...NO_LEGACY_TAILWIND_V3_UTILITY_RULES,
    ...NO_BUTTON_PRIMITIVE_STYLE_OVERRIDE_RULES,
    ...NO_ACTION_BUTTON_REDUNDANT_DISABLED_PENDING_RULES,
    NO_DISABLED_TITLE_WITHOUT_REASON_RULE,
    ...(includeFormControlDisabledTitle ? [NO_FORM_CONTROL_DISABLED_TITLE_RULE] : []),
    ...(includeRawButtonDisabledTitle ? [NO_RAW_BUTTON_DISABLED_TITLE_RULE] : []),
    ...NO_MANUAL_ERROR_BORDER_ON_FORM_CONTROLS_RULES,
    ...NO_LOW_CONTRAST_BORDER_ON_INTERACTIVE_CONTROLS_RULES,
    ...(includeRawPrimaryButton ? NO_RAW_PRIMARY_BUTTON_RULES : []),
    ...NO_STATIC_PENDING_ARIA_LABEL_RULES,
    ...NO_CONDITIONAL_ROLE_STATUS_RULES,
    ...(broadenNonInteractiveTitle ? NO_NON_INTERACTIVE_TITLE_RULES : NO_BADGE_SPAN_TITLE_RULES),
    ...(includeConditionalLoadingStatus ? NO_CONDITIONAL_LOADING_STATUS_RULES : []),
    ...(includeButtonInsideRoleStatus ? [NO_BUTTON_INSIDE_ROLE_STATUS_RULE] : []),
    ...(includeButtonInsideRoleAlert ? [NO_BUTTON_INSIDE_ROLE_ALERT_RULE] : []),
    ...(includeLoadingStatusWithoutActive ? [NO_LOADING_STATUS_WITHOUT_ACTIVE_RULE] : []),
    NO_LABEL_ARIA_LABEL_RULE,
    ...(includeUnconditionalAriaControls ? [NO_UNCONDITIONAL_ARIA_CONTROLS_RULE] : []),
    ...(includeAriaExpandedWithoutControls ? [NO_ARIA_EXPANDED_WITHOUT_CONTROLS_RULE] : []),
    NO_BARE_FOCUS_OUTLINE_NONE_ON_PROGRAMMATIC_TARGET_RULE,
    ...NO_LOW_OPACITY_FOCUS_RING_RULES,
    NO_LEGACY_LAST_ELEMENT_INDEXING_RULE,
    NO_LEGACY_CONTEXT_PROVIDER_RULE,
    NO_DEPRECATED_REACT_FORM_EVENT_RULE,
    NO_UNNAMED_TABLE_RULE,
    ...(forbidDirectClipboardWrite ? [NO_DIRECT_CLIPBOARD_WRITE_RULE] : []),
  ];
}

// Compute mutually-exclusive flat-config override blocks so overlapping legacy
// exemptions (e.g., PolicyColumnGrid.tsx, IncrementalTableModeConfig.tsx,
// TransformPresetDrawer.tsx, SecurityAuditScreen.tsx) never shadow one another.
const SCOPED_FILE_OVERRIDES = (() => {
  const byFile = new Map();
  const setFlag = (files, key, value) => {
    for (const file of files) {
      const current = byFile.get(file) ?? {
        broadenNonInteractiveTitle: true,
        forbidDirectClipboardWrite: true,
      };
      current[key] = value;
      byFile.set(file, current);
    }
  };

  setFlag(LEGACY_NON_INTERACTIVE_TITLE_EXEMPTIONS, 'broadenNonInteractiveTitle', false);
  setFlag(LEGACY_CLIPBOARD_WRITE_EXEMPTIONS, 'forbidDirectClipboardWrite', false);
  setFlag(LEGACY_BUTTON_INSIDE_ROLE_ALERT_FILES, 'includeButtonInsideRoleAlert', false);

  setFlag(['src/components/FormControls.tsx'], 'includeRawPrimaryButton', false);
  setFlag(['src/components/FormControls.tsx'], 'includeRawButtonDisabledTitle', false);
  setFlag(['src/components/FormControls.tsx'], 'includeFormControlDisabledTitle', false);
  setFlag(['src/components/ScrollableRegion.tsx'], 'includeRawOverflowXAuto', false);
  setFlag(['src/components/RecommendedRulesDrawer.tsx'], 'includeUnconditionalAriaControls', false);
  setFlag(['src/components/Tabs.tsx'], 'includeUnconditionalAriaControls', false);
  setFlag(['src/components/DestinationNamingSection.tsx'], 'includeButtonInsideRoleStatus', false);
  setFlag(
    ['src/components/DestinationNamingSection.tsx'],
    'includeAriaExpandedWithoutControls',
    false,
  );
  for (const flag of [
    'includeConditionalLoadingStatus',
    'includeLoadingStatusWithoutActive',
    'includeAriaExpandedWithoutControls',
  ]) {
    setFlag(
      [
        'src/components/Skeleton.tsx',
        'src/components/LazyModalLoadingFallback.tsx',
        'src/screens/OidcCallbackScreen.tsx',
        'src/components/LiveStatusRegion.test.tsx',
      ],
      flag,
      false,
    );
  }
  // LiveStatusRegion.test.tsx intentionally tests raw status/alert patterns without clipboard/title rules.
  setFlag(['src/components/LiveStatusRegion.test.tsx'], 'broadenNonInteractiveTitle', false);
  setFlag(['src/components/LiveStatusRegion.test.tsx'], 'forbidDirectClipboardWrite', false);

  const grouped = new Map();
  for (const [file, flags] of byFile.entries()) {
    const key = JSON.stringify(Object.entries(flags).sort(([a], [b]) => a.localeCompare(b)));
    const bucket = grouped.get(key) ?? { files: [], flags };
    bucket.files.push(file);
    grouped.set(key, bucket);
  }

  return {
    allFiles: Array.from(byFile.keys()),
    blocks: Array.from(grouped.values()).map(({ files, flags }) => ({
      files,
      rules: {
        'no-restricted-syntax': buildRestrictedSyntaxRules(flags),
      },
    })),
  };
})();

export default defineConfig(
  globalIgnores([
    'dist',
    'node_modules',
    'coverage',
    'playwright-report',
    'test-results',
    'public/mockServiceWorker.js',
    'src/api/generated/**',
  ]),
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    ...tseslint.configs.disableTypeChecked,
  },
  jsxA11y.flatConfigs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'prefer-object-has-own': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports' }],
      'jsx-a11y/label-has-associated-control': [
        'error',
        { controlComponents: ['TextInput', 'Select', 'TextArea', 'Checkbox'] },
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: [...NO_LEGACY_LUCIDE_ICON_ALIAS_PATHS, ...NO_DEPRECATED_REACT_IMPORT_PATHS],
        },
      ],
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    ignores: [
      'src/screens/**/*.{ts,tsx}',
      'src/components/**/*.{ts,tsx}',
      'src/lib/useCopyFeedback.ts',
      '**/*.test.{ts,tsx}',
    ],
    rules: {
      'no-restricted-syntax': buildRestrictedSyntaxRules({
        forbidDirectClipboardWrite: true,
      }),
    },
  },
  {
    files: ['src/lib/useCopyFeedback.ts', '**/*.test.{ts,tsx}'],
    ignores: ['src/components/LiveStatusRegion.test.tsx'],
    rules: {
      'no-restricted-syntax': buildRestrictedSyntaxRules(),
    },
  },
  {
    files: ['src/screens/**/*.{ts,tsx}', 'src/components/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}', ...SCOPED_FILE_OVERRIDES.allFiles],
    rules: {
      'no-restricted-syntax': buildRestrictedSyntaxRules({
        broadenNonInteractiveTitle: true,
        forbidDirectClipboardWrite: true,
      }),
    },
  },
  ...SCOPED_FILE_OVERRIDES.blocks,
  {
    files: ['e2e/**/*.ts', '*.config.ts'],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
  },
  prettierConfig,
);
