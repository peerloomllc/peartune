// WHAT OPENS OVER THE PAGE (../DESIGN-RULES.md, rules 9 and 10). `Sheet` comes up from the
// bottom, for choosing and editing. `Popup` is a card in the middle, for a question or a
// failure. Esc, Android's Back, Cancel and a tap beside it all do the same, the keyboard
// stays inside, and it goes back to where it was.

import { useEffect, useId, useRef } from 'react'

const open = [] // the last one is on top

// For Android's Back. True when something is open.
export function closeTop () {
  const top = open[open.length - 1]
  if (!top) return false
  top.close?.()
  return true
}

window.addEventListener('keydown', (e) => {
  const top = open[open.length - 1]
  if (!top || (e.key !== 'Escape' && e.key !== 'Tab')) return
  if (e.key === 'Escape') { e.preventDefault(); top.close?.(); return }
  const all = [...top.box.current.querySelectorAll('button:not(:disabled), input, select, [tabindex="0"]')]
  const at = all.indexOf(document.activeElement)
  const leaves = e.shiftKey ? at <= 0 : at === all.length - 1 || at < 0
  if (all.length && leaves) { e.preventDefault(); all[e.shiftKey ? all.length - 1 : 0].focus() }
}, true)

export function useOverPage (close) {
  const me = useRef({ box: { current: null } }).current
  const before = useRef(document.activeElement).current // read before a field in here takes the focus
  const y = useRef(window.scrollY).current
  me.close = close
  useEffect(() => {
    open.push(me)
    if (!me.box.current.contains(document.activeElement)) me.box.current.focus({ preventScroll: true })
    return () => {
      open.splice(open.indexOf(me), 1)
      if (before?.isConnected && before !== document.body) before.focus({ preventScroll: true })
      // An iPhone moves the page up for the keyboard and leaves it there. Only that is undone:
      // an action in here that opened another page has put it at the top.
      if (window.scrollY > y) window.scrollTo(0, y)
    }
  }, [])
  return me.box
}

export function Sheet ({ label, className = '', onClose, children }) {
  const box = useOverPage(onClose)
  return (
    <div className='sheetwrap' onClick={onClose}>
      <div ref={box} tabIndex={-1} className={'sheet ' + className} role='dialog' aria-modal='true' aria-label={label} onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>
  )
}

// One button without `onConfirm`, two of the same size with it: `cancel` left, `confirm`
// right. `onCancel` is for a question where the left button is an answer of its own.
export function Popup ({ title, children, confirm, onConfirm, danger = false, cancel = onConfirm ? 'Cancel' : 'OK', onCancel, onClose }) {
  const id = useId()
  const box = useOverPage(onClose)
  return (
    <div className='popwrap' onClick={onClose}>
      <div ref={box} tabIndex={-1} className='popup' role={onConfirm ? 'dialog' : 'alertdialog'} aria-modal='true' aria-labelledby={id + 't'} aria-describedby={id + 'd'} onClick={(e) => e.stopPropagation()}>
        <h1 id={id + 't'}>{title}</h1>
        {children && <div id={id + 'd'} className='popbody'>{children}</div>}
        <div className='btnrow'>
          <button className={onConfirm ? '' : 'primary'} onClick={onCancel || onClose}>{cancel}</button>
          {onConfirm && <button className={danger ? 'danger' : 'primary'} onClick={onConfirm}>{confirm}</button>}
        </div>
      </div>
    </div>
  )
}
