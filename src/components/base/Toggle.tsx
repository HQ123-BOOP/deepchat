import clsx from 'clsx'
import styles from './Toggle.module.css'

/** 简单的开/关开关，用于设置项 */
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
    className={clsx(styles.track, checked && styles.checked)}
    onClick={() => onChange(!checked)}
  >
    <span className={styles.knob} />
  </button>
)
