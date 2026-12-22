import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const INDEX_CSS_PATH = join(SRC_DIR, 'index.css');

const REMAPPED_PALETTES = ['slate', 'indigo', 'emerald', 'amber', 'rose', 'sky'] as const;
const TAILWIND_SHADES = [
  '50',
  '100',
  '200',
  '300',
  '400',
  '500',
  '600',
  '700',
  '800',
  '900',
  '950',
] as const;

const WCAG_AA_NORMAL_TEXT_RATIO = 4.5;

function extractBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`).exec(css);
  if (!match?.[1]) {
    throw new Error(`Could not find CSS block for selector "${selector}" in src/index.css`);
  }
  return match[1];
}

function parseHexTokens(block: string): Map<string, string> {
  const tokens = new Map<string, string>();
  const pattern = /(--md-[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g;
  for (const match of block.matchAll(pattern)) {
    const name = match[1];
    const value = match[2];
    if (name && value) {
      tokens.set(name, value.toLowerCase());
    }
  }
  return tokens;
}

function parseThemeColorMappings(themeBlock: string): Map<string, string> {
  const mappings = new Map<string, string>();
  const pattern = /--color-([a-z0-9-]+)\s*:\s*var\((--md-[a-z0-9-]+)\)\s*;/g;
  for (const match of themeBlock.matchAll(pattern)) {
    const token = match[1];
    const target = match[2];
    if (token && target) {
      mappings.set(token, target);
    }
  }
  return mappings;
}

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

function relativeLuminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  const channels = [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff].map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  const [r = 0, g = 0, b = 0] = channels;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = relativeLuminance(foregroundHex);
  const l2 = relativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe('Material 3 @theme inline palette remap & WCAG contrast contract', () => {
  const css = readFileSync(INDEX_CSS_PATH, 'utf8');
  const lightTokens = parseHexTokens(extractBlock(css, ':root'));
  const darkTokens = parseHexTokens(extractBlock(css, ":root[data-theme='dark']"));
  const themeMappings = parseThemeColorMappings(extractBlock(css, '@theme inline'));

  it('maps every Tailwind shade (50-950) for all six remapped palettes onto defined --md-* tokens', () => {
    const missingMappings: string[] = [];
    const missingThemeVars: string[] = [];

    for (const palette of REMAPPED_PALETTES) {
      for (const shade of TAILWIND_SHADES) {
        const key = `${palette}-${shade}`;
        const targetVar = themeMappings.get(key);
        if (!targetVar) {
          missingMappings.push(`--color-${key}`);
          continue;
        }
        if (!lightTokens.has(targetVar)) {
          missingThemeVars.push(`:root missing ${targetVar} (referenced by --color-${key})`);
        }
        if (!darkTokens.has(targetVar)) {
          missingThemeVars.push(
            `:root[data-theme='dark'] missing ${targetVar} (referenced by --color-${key})`,
          );
        }
      }
    }

    expect(missingMappings).toEqual([]);
    expect(missingThemeVars).toEqual([]);
  });

  it('ensures no source file under ui/src references an unmapped shade from the six remapped palettes', () => {
    const utilityPattern = new RegExp(
      `(?:^|[\\s'"\`:/])(?:bg|text|border(?:-[trblxy])?|ring(?:-offset)?|divide(?:-[xy])?|outline|fill|stroke|from|via|to|decoration|accent|caret|shadow|placeholder)-(${REMAPPED_PALETTES.join('|')})-(\\d+)(?:\\/\\d+)?(?=$|[\\s'"\`},)])`,
      'g',
    );

    const unmappedUsages: string[] = [];
    for (const filePath of collectSourceFiles(SRC_DIR)) {
      const content = readFileSync(filePath, 'utf8');
      const relPath = relative(SRC_DIR, filePath);
      for (const match of content.matchAll(utilityPattern)) {
        const palette = match[1];
        const shade = match[2];
        if (!palette || !shade) continue;
        const key = `${palette}-${shade}`;
        if (!themeMappings.has(key)) {
          unmappedUsages.push(`${relPath}: ${key}`);
        }
      }
    }

    expect(unmappedUsages).toEqual([]);
  });

  it('meets WCAG 2.2 AA (>= 4.5:1) contrast for every --md-on-*-container token against its tint and container surfaces in both light and dark themes', () => {
    const themes = [
      { name: 'light', tokens: lightTokens },
      { name: 'dark', tokens: darkTokens },
    ] as const;

    const failures: string[] = [];

    for (const { name, tokens } of themes) {
      const onContainerTokens = [...tokens.entries()].filter(([key]) =>
        /^--md-on-[a-z0-9-]+-container$/.test(key),
      );
      expect(onContainerTokens.length).toBeGreaterThan(0);

      for (const [fgToken, fgHex] of onContainerTokens) {
        const role = fgToken.replace(/^--md-on-/, '').replace(/-container$/, '');
        const surfaces = [`--md-${role}-container`, `--md-${role}-tint`];

        let checkedAnySurface = false;
        for (const bgToken of surfaces) {
          const bgHex = tokens.get(bgToken);
          if (!bgHex) continue;
          checkedAnySurface = true;

          const ratio = contrastRatio(fgHex, bgHex);
          if (ratio < WCAG_AA_NORMAL_TEXT_RATIO) {
            failures.push(
              `${name}: ${fgToken} (${fgHex}) on ${bgToken} (${bgHex}) = ${ratio.toFixed(2)}:1 (< ${WCAG_AA_NORMAL_TEXT_RATIO}:1)`,
            );
          }
        }

        expect(
          checkedAnySurface,
          `${name}: expected at least one matching surface for ${fgToken}`,
        ).toBe(true);
      }
    }

    expect(failures).toEqual([]);
  });

  it('maps --color-placeholder to --md-placeholder and meets WCAG 2.2 AA (>= 4.5:1) against input surface in light, dark, and print themes', () => {
    expect(themeMappings.get('placeholder')).toBe('--md-placeholder');

    const printBlockMatch =
      /@media\s+print\s*\{[\s\S]*?:root,\s*:root\[data-theme='dark'\]\s*\{([\s\S]*?)\}/.exec(css);
    expect(printBlockMatch?.[1]).toBeTruthy();
    const printTokens = parseHexTokens(printBlockMatch![1]!);

    const themes = [
      { name: 'light', tokens: lightTokens },
      { name: 'dark', tokens: darkTokens },
      { name: 'print', tokens: printTokens },
    ] as const;

    for (const { name, tokens } of themes) {
      const placeholderHex = tokens.get('--md-placeholder');
      const surfaceHex = tokens.get('--md-surface-container-lowest');
      expect(placeholderHex, `${name}: missing --md-placeholder`).toBeTruthy();
      expect(surfaceHex, `${name}: missing --md-surface-container-lowest`).toBeTruthy();

      const ratio = contrastRatio(placeholderHex!, surfaceHex!);
      expect(
        ratio,
        `${name}: --md-placeholder (${placeholderHex}) on --md-surface-container-lowest (${surfaceHex}) = ${ratio.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT_RATIO);
    }
  });
});
