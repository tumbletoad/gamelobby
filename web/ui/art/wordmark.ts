// ARENA, drawn as cut plate. Each letter sits on a 120 by 100 grid with 36 unit stems.
const letters = [
  'M0 100V34L34 0H86L120 34V100H84V74H36V100ZM36 42V50H84V42Z',
  'M0 0H92L120 26V46L104 60L120 76V100H84V84L72 72H36V100H0ZM36 32V40H84V32Z',
  'M0 0H120V28H36V37H104V63H36V72H120V100H0Z',
  'M0 0H38L84 52V0H120V100H82L36 48V100H0Z',
  'M0 100V34L34 0H86L120 34V100H84V74H36V100ZM36 42V50H84V42Z',
]

export const wordmark = `<svg viewBox="0 0 656 100" role="img" aria-label="Arena" fill="currentColor" fill-rule="evenodd">${letters
  .map((d, i) => `<path transform="translate(${i * 134})" d="${d}"/>`)
  .join('')}</svg>`
