// About > Open source licenses: the packages in the app with the full text of their
// licenses, one row per license. The list comes from scripts/licenses.mjs.

import { useState } from 'react'
import { CaretRight } from '@phosphor-icons/react'
import { haptic } from './bridge'
import { Sheet } from './Popup'

const LICENSES = typeof __LICENSES__ === 'object' ? __LICENSES__ : []

export function Licenses ({ onClose }) {
  const [shown, setShown] = useState(null)
  return (
    <Sheet label='Open source licenses' className='notes' onClose={onClose}>
      <h1>Open source licenses</h1>
      {LICENSES.map(({ license, texts }) => {
        const on = shown === license
        return (
          <div key={license} className='license'>
            <button onClick={() => { haptic('light'); setShown(on ? null : license) }} aria-expanded={on}>
              <span className='name'>{license}</span>
              {texts.reduce((n, t) => n + t.packages.length, 0)}
              <CaretRight size={15} weight='regular' className={'caret' + (on ? ' open' : '')} />
            </button>
            {on && texts.map(t => (
              <div key={t.packages[0]} className='text'>
                <b>{t.packages.join('\n')}</b>
                {t.text}
              </div>
            ))}
          </div>
        )
      })}
      <div className='acts'>
        <button className='primary wide' onClick={() => { haptic('light'); onClose() }}>OK</button>
      </div>
    </Sheet>
  )
}
