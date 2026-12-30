// Run with Electron. Its hidden page turns the SVG into every icon format without another dependency.
import { app, BrowserWindow } from 'electron'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const folder = join(import.meta.dirname, '../icon')

app.setPath('userData', join(import.meta.dirname, '../build/icon'))
const svg = 'data:image/svg+xml;base64,' + await readFile(join(folder, 'icon.svg'), 'base64')
let win

async function png(size, inset = 0) {
  const url = await win.webContents.executeJavaScript(`(async () => {
    const image = new Image()
    image.src = ${JSON.stringify(svg)}
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = ${size}
    canvas.getContext('2d').drawImage(image, ${inset}, ${inset}, ${size - 2 * inset}, ${size - 2 * inset})
    return canvas.toDataURL()
  })()`)
  return Buffer.from(url.split(',')[1], 'base64')
}

async function ico(sizes) {
  const images = await Promise.all(sizes.map(size => png(size)))
  const head = Buffer.alloc(6 + 16 * sizes.length)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(sizes.length, 4)
  let offset = head.length
  images.forEach((image, i) => {
    const at = 6 + 16 * i
    head.writeUInt8(sizes[i] % 256, at)
    head.writeUInt8(sizes[i] % 256, at + 1)
    head.writeUInt16LE(1, at + 4)
    head.writeUInt16LE(32, at + 6)
    head.writeUInt32LE(image.length, at + 8)
    head.writeUInt32LE(offset, at + 12)
    offset += image.length
  })
  return Buffer.concat([head, ...images])
}

async function icns(types) {
  const blocks = await Promise.all(Object.entries(types).map(async ([type, size]) => {
    // Apple's grid leaves a margin of 100 in 1024 around the tile.
    const image = await png(size, Math.round(size * 100 / 1024))
    const head = Buffer.alloc(8)
    head.write(type)
    head.writeUInt32BE(image.length + 8, 4)
    return Buffer.concat([head, image])
  }))
  const head = Buffer.alloc(8)
  head.write('icns')
  head.writeUInt32BE(8 + blocks.reduce((sum, block) => sum + block.length, 0), 4)
  return Buffer.concat([head, ...blocks])
}

// Electron is only ready after this module has loaded, so nothing here may await that at the top level.
app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false })
  await win.loadURL('data:text/html,')
  await writeFile(join(folder, 'icon.png'), await png(512))
  await writeFile(join(folder, 'icon.ico'), await ico([16, 20, 24, 32, 40, 48, 64, 128, 256]))
  await writeFile(join(folder, 'icon.icns'), await icns({
    ic11: 32, ic12: 64, ic07: 128, ic13: 256, ic08: 256, ic14: 512, ic09: 512, ic10: 1024
  }))
  app.quit()
}).catch(error => {
  console.error(error)
  app.exit(1)
})
