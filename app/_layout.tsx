// Without this file expo-router wraps the app in a SafeAreaView of its own on iPhone.
// app/index.tsx already leaves room for the status bar and the page for the bottom edge, so
// there was an empty strip at the top and a white bar at both ends.

import { Slot } from 'expo-router'

export default function RootLayout () {
  return <Slot />
}
