// The dashboard's shared chrome: the modal, the themed confirm/notify dialog and
// the collapse. Split out of App.jsx when the first-run wizard needed the same
// pieces - two components importing each other for a <Modal> is how a cycle
// starts.

import { useState, useEffect, useRef } from 'react'
import { X } from '@phosphor-icons/react'
import { NO_ANSWER } from './api'

/* ---- whatever opens over the page ------------------------------------------ */
// ../../../../DESIGN-RULES.md, rule 10. Esc and the browser's Back close the top one the way
// its own Cancel does, the keyboard stays inside, and it goes back to where it was.
const openNow = [] // the last one is on top

window.addEventListener('keydown', e => {
  const top = openNow[openNow.length - 1]
  if (!top || (e.key !== 'Escape' && e.key !== 'Tab')) return
  if (e.key === 'Escape') return top.close()
  const all = [...top.box.current.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href]')]
  const at = all.indexOf(document.activeElement)
  const leaves = e.shiftKey ? at <= 0 : at === all.length - 1 || at < 0
  if (all.length && leaves) { e.preventDefault(); all[e.shiftKey ? all.length - 1 : 0].focus() }
})
window.addEventListener('popstate', () => openNow[openNow.length - 1]?.close())

function useOverPage (close) {
  const me = useRef({ box: { current: null } }).current
  const before = useRef(document.activeElement).current // read before a field in here takes the focus
  me.close = close
  useEffect(() => {
    openNow.push(me)
    // Something for Back to take away. The entry stays when the window is closed another
    // way, and the next window uses it again.
    if (history.state?.spare) history.replaceState({ over: true }, '')
    else history.pushState({ over: true }, '')
    if (!me.box.current.contains(document.activeElement)) me.box.current.focus({ preventScroll: true })
    return () => {
      openNow.splice(openNow.indexOf(me), 1)
      if (history.state?.over) history.replaceState({ spare: true }, '')
      if (before?.isConnected && before !== document.body) before.focus({ preventScroll: true })
    }
  }, [])
  return me.box
}

/* ---- themed confirm (replaces window.confirm on the control plane) --------- */
let _pushConfirm = null
export function askConfirm (opts) {
  return new Promise(resolve => {
    if (!_pushConfirm) return resolve(window.confirm(opts.message || opts.title))
    _pushConfirm({ ...opts, resolve })
  })
}

// An informational popup (single button), themed like the confirm dialog. Used
// for the outcome of Test / Save / Rescan instead of a line of loose green text, and
// for anything that did not work. No message means the server never answered.
export function notify (title, message) {
  return askConfirm({ title, message: message || NO_ANSWER, confirmLabel: 'OK', info: true })
}

// A height+fade collapse, always mounted so it animates BOTH ways (open and close).
export function Collapse ({ open, children }) {
  return <div className={'collapse' + (open ? ' open' : '')}>{children}</div>
}

export function ConfirmHost () {
  const [c, setC] = useState(null)
  useEffect(() => { _pushConfirm = setC; return () => { _pushConfirm = null } }, [])
  if (!c) return null
  return <Ask c={c} close={v => { c.resolve(v); setC(null) }} />
}

function Ask ({ c, close }) {
  const box = useOverPage(() => close(false))
  return (
    <div className='overlay ask' onMouseDown={e => { if (e.target === e.currentTarget) close(false) }}>
      <div ref={box} tabIndex={-1} className='modal confirm' role='alertdialog' aria-modal='true' aria-labelledby='ask-title' aria-describedby='ask-text'>
        <h3 id='ask-title'>{c.title}</h3>
        {c.message && <p id='ask-text' className='hint'>{c.message}</p>}
        <div className={'confirm-actions' + (c.info ? ' center' : '')}>
          {!c.info && <button className='ghost' onClick={() => close(false)}>{c.cancelLabel || 'Cancel'}</button>}
          <button className={c.danger ? 'destructive' : ''} onClick={() => close(true)} autoFocus>{c.confirmLabel || 'Confirm'}</button>
        </div>
      </div>
    </div>
  )
}

export function Modal ({ title, onClose, children }) {
  const box = useOverPage(onClose)
  return (
    <div className='overlay' onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={box} tabIndex={-1} className='modal' role='dialog' aria-modal='true' aria-label={title}>
        <div className='modal-head'>
          <h3>{title}</h3>
          <button className='iconbtn' onClick={onClose} aria-label='Close'><X size={17} /></button>
        </div>
        {children}
      </div>
    </div>
  )
}
