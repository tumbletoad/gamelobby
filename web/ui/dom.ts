/** Every string from the network reaches the page through these helpers, as text and never as markup. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  node.append(...children)
  return node
}

export function button(label: string, className: string, onClick?: () => void): HTMLButtonElement {
  const node = el('button', className, label)
  node.type = onClick ? 'button' : 'submit'
  if (onClick) node.addEventListener('click', onClick)
  return node
}

/** Skips unchanged text, so live regions only speak when something happened. */
export function setText(node: HTMLElement, value: string): void {
  if (node.textContent !== value) node.textContent = value
}

/** Parses artwork that ships with this package. Never pass it anything from a View. */
export function artwork(markup: string): SVGElement {
  const template = document.createElement('template')
  template.innerHTML = markup
  return template.content.firstElementChild as SVGElement
}
