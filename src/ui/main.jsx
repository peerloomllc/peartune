import { createRoot } from 'react-dom/client'
import App from './App'
import { injectGlobalStyles, loadThemePref, resolveTheme } from './theme'
import './styles.css'

// Theme BEFORE the first paint. The shell already stamped data-theme on <html>
// from the preference it read out of the worklet, so this is belt and braces for
// the browser preview (and for a boot where the shell could not read it). Not
// applyThemePref: that would persist and report, which is not this file's job.
injectGlobalStyles()
document.documentElement.setAttribute('data-theme', resolveTheme(loadThemePref()))

// Text at the phone's own size, up to 140%. The shell does it for Android with textZoom;
// `--text-scale` is for what has to grow with the letters inside it.
window.__pearText = (percent) => {
  document.documentElement.style.setProperty('--text-scale', percent / 100)
  if (window.webkit?.messageHandlers) document.body.style.webkitTextSizeAdjust = percent + '%'
}
window.__pearText(Number(window.__pearTextSize) || 100)

// Android: after zooming with the keyboard open the page can stay moved up a little.
if (window.__pearPlatform === 'android' && window.visualViewport) {
  let zoomed = false
  visualViewport.addEventListener('resize', () => {
    if (visualViewport.scale > 1) zoomed = true
    else if (zoomed) { zoomed = false; setTimeout(() => { if (visualViewport.scale === 1) document.getElementById('root').scrollIntoView() }, 300) }
  })
}

createRoot(document.getElementById('root')).render(<App />)
