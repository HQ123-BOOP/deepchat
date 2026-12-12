import styles from './Toggle.module.css'

/** 简单的开/关开关，用于设置项；视觉状态由 aria-checked 驱动 */
export const Toggle = ({
  checked,
  onChange,
  label,
}: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    className={styles.switch}
    onClick={() => onChange(!checked)}
  >
    <span className={styles.thumb} />
  </button>
)
