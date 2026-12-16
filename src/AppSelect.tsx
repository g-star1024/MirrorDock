export type SelectOption = { value: string; label: string; hint?: string };

type AppSelectProps = {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
};

/**
 * 统一选择控件。
 *
 * 使用原生 select 保留表单、键盘、读屏和移动端语义；支持
 * `appearance: base-select` 的 WebView 会应用 Aurora 的浮层样式，
 * 不支持的环境回退到带自定义箭头的系统下拉，不丢失功能。
 */
export function AppSelect({ value, options, onChange, ariaLabel, disabled, className }: AppSelectProps) {
  return (
    <select
      className={`select app-select-control${className ? ` ${className}` : ""}`}
      value={value}
      aria-label={ariaLabel}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
