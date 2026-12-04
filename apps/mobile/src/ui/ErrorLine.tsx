// An error line (W4b): under a field or at the top of a sheet or screen, read out by a screen reader
// when it appears or changes.
import { useEffect } from 'react'
import { AccessibilityInfo, Platform, Text } from 'react-native'
import { ui } from './theme.ts'

export function ErrorLine({ text }: { text: string | null | undefined }): React.JSX.Element | null {
  useEffect(() => {
    // Android reads the live region; iOS has none, so it is announced there
    if (text && Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(text)
  }, [text])
  if (!text) return null
  return (
    <Text style={ui.error} accessibilityLiveRegion="polite">
      {text}
    </Text>
  )
}
