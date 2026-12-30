const paths = {
  games: 'M3.5 4.5h5.5v5.5H3.5zM11 4.5h5.5v5.5H11zM3.5 12h5.5v3.5H3.5zM11 12h5.5v3.5H11z',
  party: 'M7 9.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM1.8 16.5c.3-3 2.300-4.700 5.200-4.700s4.900 1.700 5.200 4.700M13 4.200a2.600 2.600 0 0 1 0 5M14.600 12c2.100.500 3.300 2.100 3.600 4.500',
  history: 'M10 3a7 7 0 1 1 0 14 7 7 0 0 1 0-14zM10 6v4.500l3 1.500',
  settings: 'M3 6h7M14 6h3M3 14h3M10 14h7M12 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM8 12a2 2 0 1 1 0 4 2 2 0 0 1 0-4z',
  copy: 'M7 7h9.500v9.500H7zM13 7V3.500H3.500V13H7',
  check: 'M4 10.500l4 4 8-9',
  close: 'M5 5l10 10M15 5L5 15',
  swap: 'M4 7.500h12l-3-3M16 12.500H4l3 3',
  leave: 'M11.500 4H4v12h7.500M8.500 10H17M14 7l3 3-3 3',
  warning: 'M10 3.500l7.500 13h-15zM10 8.500v4M10 14.500v.500',
  info: 'M10 3a7 7 0 1 1 0 14 7 7 0 0 1 0-14zM10 9.500V14M10 6.300v.400',
  play: 'M6 4l10 6-10 6z',
  stop: 'M5 5h10v10H5z'
} as const

export type IconName = keyof typeof paths

export function Icon({ name }: { name: IconName }) {
  return <svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d={paths[name]} /></svg>
}
