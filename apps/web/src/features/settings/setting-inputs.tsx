import { useState } from 'react';

export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="seg">
      <legend className="sr">{label}</legend>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </fieldset>
  );
}

/** 失焦或按回车时保存，输入无效时恢复原值。 */
export function NumberSetting({
  id,
  value,
  onCommit,
  min = 1,
}: {
  id: string;
  value: number;
  min?: number;
  onCommit: (n: number) => void;
}) {
  const [text, setText] = useState(String(value));
  const commit = () => {
    const n = Number(text);
    if (text.trim() !== '' && Number.isInteger(n) && n >= min) {
      if (n !== value) onCommit(n);
    } else setText(String(value));
  };
  return (
    <input
      id={id}
      className="input narrow"
      type="number"
      min={min}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && commit()}
    />
  );
}

/** Optional text (a path), saved on blur or Enter; empty means the default (null). */
export function TextSetting({
  id,
  value,
  onCommit,
  placeholder,
}: {
  id: string;
  value: string | null;
  onCommit: (text: string | null) => void;
  placeholder?: string;
}) {
  const [text, setText] = useState(value ?? '');
  const commit = () => {
    const next = text.trim() === '' ? null : text.trim();
    if (next !== value) onCommit(next);
  };
  return (
    <input
      id={id}
      name={id}
      className="input mono"
      placeholder={placeholder}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && commit()}
    />
  );
}
