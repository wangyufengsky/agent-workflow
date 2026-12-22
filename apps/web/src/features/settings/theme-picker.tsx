import { SYSTEM_THEME_MAP, type ThemeId, ThemePreference, themePreferenceSchema } from '@aw/shared';
import { THEME_LABEL } from '../../copy/themes.ts';
import { THEMES } from '../../theme/registry.ts';
import styles from './theme-picker.module.css';

function SwatchHalf({ themeId }: { themeId: ThemeId }) {
  const tokens = THEMES[themeId].tokens;
  return (
    <span className={styles.previewHalf} aria-hidden="true">
      <span className={styles.swSidebar} style={{ background: tokens.sidebar }}>
        <span className={styles.swBar} style={{ background: tokens.ink }} />
        <span className={styles.swBarAccent} style={{ background: tokens.accent }} />
        <span className={styles.swBar} style={{ background: tokens.ink }} />
      </span>
      <span className={styles.swMain} style={{ background: tokens.bg }}>
        <span className={styles.swLine} style={{ background: tokens.ink }} />
        <span className={styles.swDot} style={{ background: tokens.accent }} />
      </span>
    </span>
  );
}

function ThemePreview({ preference }: { preference: ThemePreference }) {
  if (preference === ThemePreference.System) {
    return (
      <span className={styles.previewSplit} aria-hidden="true">
        <SwatchHalf themeId={SYSTEM_THEME_MAP.light} />
        <SwatchHalf themeId={SYSTEM_THEME_MAP.dark} />
      </span>
    );
  }
  return (
    <span className={styles.preview} aria-hidden="true">
      <SwatchHalf themeId={preference} />
    </span>
  );
}

/**
 * Visual theme swatch picker in Settings. Uses `<fieldset>` + `<legend>` + `<button aria-pressed>` so Playwright
 * `getByRole('group', { name: '主题' }).getByRole('button', { name: label })` stays compatible with existing E2E tests.
 */
export function ThemePicker({
  label,
  value,
  onChange,
}: {
  label: string;
  value: ThemePreference;
  onChange: (value: ThemePreference) => void;
}) {
  return (
    <fieldset className={styles.group}>
      <legend className="sr">{label}</legend>
      {themePreferenceSchema.options.map((pref) => {
        const selected = pref === value;
        return (
          <button
            key={pref}
            type="button"
            className={styles.card}
            aria-pressed={selected}
            onClick={() => onChange(pref)}
          >
            <ThemePreview preference={pref} />
            <span className={styles.nameRow}>
              <span className={styles.name}>{THEME_LABEL[pref]}</span>
              <span className={styles.indicator} aria-hidden="true" />
            </span>
          </button>
        );
      })}
    </fieldset>
  );
}
