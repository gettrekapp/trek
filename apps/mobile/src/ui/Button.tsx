import { Pressable, Text } from 'react-native'
import { colors, ui } from './theme.ts'

export function Button({ label, onPress, disabled, ghost, danger, selected, accessibilityLabel }: { label: string; onPress: () => void; disabled?: boolean; ghost?: boolean; danger?: boolean; /** For a choice between buttons (a toggle) */ selected?: boolean; /** What a screen reader says instead of the label, for a button whose label needs its context ("Run") */ accessibilityLabel?: string }): React.JSX.Element {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={selected === undefined ? { disabled: !!disabled } : { disabled: !!disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [ghost ? ui.ghost : ui.button, danger && !ghost ? { backgroundColor: colors.danger } : null, { opacity: disabled ? 0.4 : pressed ? 0.7 : 1 }]}
    >
      <Text style={[ghost ? ui.ghostText : ui.buttonText, danger ? { color: ghost ? colors.danger : colors.bg } : null]}>{label}</Text>
    </Pressable>
  )
}
