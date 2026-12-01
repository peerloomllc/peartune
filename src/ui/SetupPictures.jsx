// Picture cards for first-run setup (mockup approved by Tim 2026-12-01:
// https://claude.ai/artifact/1dXeAYEnueK6FbF7yZkcXc). Inline SVG coloured from
// the theme variables, so light and dark both work; the moving parts are the
// `.pic-*` classes in styles.css, which stand still under Reduce motion.

const P = 'var(--color-primary)'
const A = 'var(--color-accent)'
const T2 = 'var(--color-text-secondary)'
const BORDER = 'var(--color-border)'
const CARD = 'var(--color-surface-card)'
const ELEV = 'var(--color-surface-elevated)'
const BASE = 'var(--color-surface-base)'
const TRACK = 'var(--color-track)'
const OK = 'var(--color-success)'
const INK = 'var(--color-text-primary)'

const label = { fill: T2, fontSize: 11, fontFamily: 'inherit' }

function Note ({ className, color }) {
  return (
    <g className={className}>
      <circle cx='116' cy='104' r='5' style={{ fill: color }} />
      <path d='M120 104 v-14 l7 3' fill='none' style={{ stroke: color }} strokeWidth='2' strokeLinecap='round' />
    </g>
  )
}

// Welcome: music plays from a computer at home straight to a phone.
export function HomeToPhone () {
  return (
    <svg className='pic' viewBox='0 0 342 200' role='img' aria-label='Music plays from a computer at home straight to a phone, wherever the phone is'>
      <rect width='342' height='200' rx='16' style={{ fill: CARD }} />
      <path d='M22 120 l52 -36 l52 36' fill='none' style={{ stroke: BORDER }} strokeWidth='2' strokeLinejoin='round' />
      <rect x='32' y='118' width='84' height='56' rx='6' style={{ fill: ELEV, stroke: BORDER }} strokeWidth='2' />
      <rect x='42' y='96' width='64' height='44' rx='5' style={{ fill: BASE, stroke: P }} strokeWidth='2' />
      <rect x='66' y='140' width='16' height='10' style={{ fill: P }} opacity='.6' />
      <rect x='56' y='150' width='36' height='4' rx='2' style={{ fill: P }} opacity='.6' />
      <rect className='pic-eq' x='56' y='106' width='6' height='26' rx='2' style={{ fill: P }} />
      <rect className='pic-eq pic-d2' x='66' y='106' width='6' height='26' rx='2' style={{ fill: A }} />
      <rect className='pic-eq pic-d3' x='76' y='106' width='6' height='26' rx='2' style={{ fill: P }} />
      <rect className='pic-eq' x='86' y='106' width='6' height='26' rx='2' style={{ fill: A }} />
      <text x='16' y='190' style={label}>The computer with the music</text>
      <line x1='116' y1='104' x2='262' y2='98' style={{ stroke: BORDER }} strokeWidth='2' strokeDasharray='3 6' />
      <Note className='pic-note' color={P} />
      <Note className='pic-note pic-n2 pic-extra' color={A} />
      <Note className='pic-note pic-n3 pic-extra' color={P} />
      <circle className='pic-ring pic-extra' cx='296' cy='92' r='40' fill='none' style={{ stroke: P }} strokeWidth='1.5' />
      <rect x='270' y='44' width='52' height='96' rx='10' style={{ fill: BASE, stroke: T2 }} strokeWidth='2' />
      <rect x='287' y='50' width='18' height='4' rx='2' style={{ fill: T2 }} opacity='.5' />
      <rect x='280' y='62' width='32' height='32' rx='5' style={{ fill: A }} opacity='.85' />
      <circle cx='296' cy='78' r='7' style={{ fill: BASE }} opacity='.5' />
      <rect x='280' y='102' width='32' height='4' rx='2' style={{ fill: TRACK }} />
      <rect x='280' y='102' width='18' height='4' rx='2' style={{ fill: P }} />
      <path d='M291 116 l10 6 l-10 6 z' style={{ fill: P }} />
      <text x='296' y='190' textAnchor='middle' style={label}>Your phone</text>
    </svg>
  )
}

// "It's mine": your own computer at home.
export function MineIcon () {
  return (
    <svg className='pic-icon' viewBox='0 0 72 72' aria-hidden='true'>
      <rect width='72' height='72' rx='14' style={{ fill: ELEV }} />
      <path d='M12 36 l24 -18 l24 18' fill='none' style={{ stroke: T2 }} strokeWidth='2.5' strokeLinejoin='round' />
      <rect x='18' y='34' width='36' height='26' rx='3' style={{ fill: BASE, stroke: T2 }} strokeWidth='2' />
      <g className='pic-bob'>
        <rect x='24' y='38' width='24' height='15' rx='2' style={{ fill: ELEV, stroke: P }} strokeWidth='2' />
        <rect className='pic-wave' x='29' y='41' width='3' height='9' rx='1.5' style={{ fill: P }} />
        <rect className='pic-wave pic-d2' x='35' y='41' width='3' height='9' rx='1.5' style={{ fill: A }} />
        <rect className='pic-wave pic-d3' x='41' y='41' width='3' height='9' rx='1.5' style={{ fill: P }} />
      </g>
    </svg>
  )
}

// "It's a friend's": a friend passes music to you.
export function FriendIcon () {
  return (
    <svg className='pic-icon' viewBox='0 0 72 72' aria-hidden='true'>
      <rect width='72' height='72' rx='14' style={{ fill: ELEV }} />
      <circle cx='20' cy='30' r='7' fill='none' style={{ stroke: A }} strokeWidth='2.5' />
      <path d='M8 54 c2 -8 7 -12 12 -12 s10 4 12 12' fill='none' style={{ stroke: A }} strokeWidth='2.5' strokeLinecap='round' />
      <circle cx='52' cy='30' r='7' fill='none' style={{ stroke: P }} strokeWidth='2.5' />
      <path d='M40 54 c2 -8 7 -12 12 -12 s10 4 12 12' fill='none' style={{ stroke: P }} strokeWidth='2.5' strokeLinecap='round' />
      <g className='pic-pass'>
        <circle cx='24' cy='18' r='3' style={{ fill: P }} />
        <path d='M27 18 v-8 l4 2' fill='none' style={{ stroke: P }} strokeWidth='2' strokeLinecap='round' />
      </g>
    </svg>
  )
}

// "I don't have one yet": play the samples.
export function DemoIcon () {
  return (
    <svg className='pic-icon sm' viewBox='0 0 48 48' aria-hidden='true'>
      <circle cx='24' cy='24' r='22' style={{ fill: ELEV }} />
      <path d='M20 16 l12 8 l-12 8 z' style={{ fill: P }} />
    </svg>
  )
}

// Pairing: the dashboard shows a code with a five-minute timer; the phone scans it.
export function ScanCode () {
  const dots = [[70, 66, 8, 8], [70, 84, 14, 6], [88, 94, 8, 14], [72, 106, 10, 8]]
  return (
    <svg className='pic' viewBox='0 0 342 200' role='img' aria-label='The PearTune dashboard shows a pairing code with a five-minute timer, and the phone scans it'>
      <rect width='342' height='200' rx='16' style={{ fill: CARD }} />
      <rect x='28' y='26' width='168' height='112' rx='8' style={{ fill: ELEV, stroke: T2 }} strokeWidth='2' />
      <rect x='96' y='138' width='32' height='14' style={{ fill: BORDER }} />
      <rect x='76' y='152' width='72' height='5' rx='2.5' style={{ fill: BORDER }} />
      <text x='40' y='46' style={{ ...label, fontSize: 10 }}>PearTune dashboard</text>
      <rect x='40' y='54' width='70' height='70' rx='4' style={{ fill: INK }} />
      {[[46, 60], [86, 60], [46, 100]].map(([x, y]) => <rect key={x + '-' + y} x={x} y={y} width='18' height='18' style={{ fill: BASE }} />)}
      {dots.map(([x, y, w, h]) => <rect key={x + '-' + y} x={x} y={y} width={w} height={h} style={{ fill: BASE }} />)}
      <circle cx='152' cy='88' r='12' fill='none' style={{ stroke: BORDER }} strokeWidth='3' />
      <circle className='pic-timer' cx='152' cy='88' r='12' fill='none' style={{ stroke: P }} strokeWidth='3' strokeDasharray='75' transform='rotate(-90 152 88)' />
      <text x='152' y='118' textAnchor='middle' style={{ ...label, fontSize: 10 }}>5 min</text>
      <g className='pic-hold'>
        <rect x='226' y='44' width='72' height='128' rx='12' style={{ fill: BASE, stroke: P }} strokeWidth='2' />
        <rect x='250' y='50' width='24' height='4' rx='2' style={{ fill: P }} opacity='.5' />
        <path d='M240 80 v-10 h10 M274 70 h10 v10 M284 110 v10 h-10 M250 120 h-10 v-10' fill='none' style={{ stroke: P }} strokeWidth='2.5' strokeLinecap='round' />
        <rect className='pic-scan' x='242' y='78' width='40' height='2.5' rx='1.25' style={{ fill: A }} />
        <g className='pic-ok'>
          <circle cx='262' cy='148' r='10' style={{ fill: OK }} />
          <path d='M257 148 l4 4 l7 -8' fill='none' style={{ stroke: BASE }} strokeWidth='2.5' strokeLinecap='round' strokeLinejoin='round' />
        </g>
      </g>
    </svg>
  )
}
