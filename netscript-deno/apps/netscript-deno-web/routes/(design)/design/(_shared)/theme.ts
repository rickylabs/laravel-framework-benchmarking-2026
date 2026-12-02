import manifest from '@app/assets/tokens.json' with { type: 'json' };
import { type AppTheme, appTheme, themeFontImports, themeLabel } from '@app/lib/theme.ts';

type PresetId = keyof typeof manifest.presets;

// Vite enumerates installed preview files without importing CSS or probing missing URLs.
const previewStylesheets = import.meta.glob('/static/presets/*.css', {
  query: '?url',
  import: 'default',
});

/** Only development design middleware and pages resolve preview presets. */
export function designTheme(url: URL): AppTheme & { readonly id: PresetId } {
  const configured = appTheme();
  const requested = url.searchParams.get('preset');
  const candidate = requested && Object.hasOwn(manifest.presets, requested) &&
      Object.hasOwn(previewStylesheets, `/static/presets/${requested}.css`)
    ? requested
    : configured.id;
  if (!Object.hasOwn(manifest.presets, candidate)) {
    throw new Error('Unknown configured token preset');
  }
  const id = candidate as PresetId;
  return {
    id,
    preset: manifest.presets[id],
    label: themeLabel(id),
    fontImports: themeFontImports(id),
    previewStylesheet: id === configured.id ? undefined : `/presets/${id}.css`,
  };
}
