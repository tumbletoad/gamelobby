import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopBridge, Internet, Sharing } from '../bridge.ts'

const bridge: DesktopBridge = {
  platform: process.platform as DesktopBridge['platform'],
  version: process.argv.find(a => a.startsWith('--app-version='))?.slice(14) ?? '',
  sharing: () => ipcRenderer.invoke('sharing'),
  setSharing: on => ipcRenderer.invoke('set-sharing', on),
  onSharing(listener) {
    const relay = (_: unknown, sharing: Sharing) => listener(sharing)
    ipcRenderer.on('sharing', relay)
    return () => { ipcRenderer.off('sharing', relay) }
  },
  ...process.argv.includes('--internet') && { internet: {
    state: () => ipcRenderer.invoke('internet'),
    set: party => ipcRenderer.invoke('set-internet', party),
    renew: () => ipcRenderer.invoke('renew-internet'),
    copyLink: () => ipcRenderer.invoke('copy-internet-link'),
    onChange(listener) {
      const relay = (_: unknown, state: Internet) => listener(state)
      ipcRenderer.on('internet', relay)
      return () => { ipcRenderer.off('internet', relay) }
    }
  } satisfies DesktopBridge['internet'] },
  resolveInvite: text => ipcRenderer.invoke('resolve-invite', text),
  leaveHost: () => ipcRenderer.invoke('leave-host'),
  // Only right after a press. The page cannot reach this copy of the check.
  openInvite: async () => navigator.userActivation.isActive && ipcRenderer.invoke('open-invite'),
  copy: text => ipcRenderer.invoke('copy', text),
  saved: {
    read: () => ipcRenderer.sendSync('saved'),
    write: (changes, takesOlder = false) => ipcRenderer.sendSync('save', changes, takesOlder) === true,
    keepHistory: on => ipcRenderer.sendSync('keep-history', on) === true,
    clearHistory: () => ipcRenderer.invoke('clear-history')
  },
  showGuide: () => ipcRenderer.send('show-guide'),
  setTheme: theme => ipcRenderer.send('set-theme', theme),
  setBar: height => ipcRenderer.send('set-bar', height),
  setPlaying: (playing, fullscreen) => ipcRenderer.send('set-playing', playing, fullscreen)
}

// This also runs in the game's frame, before the game. It does not run in a blank frame a game adds itself.
// WebRTC opens ports on the network, which no
// Content-Security-Policy forbids and which makes Windows ask the player about its firewall.
contextBridge.executeInMainWorld({ func: () => {
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) Reflect.deleteProperty(globalThis, name)
} })

// Only the page itself gets the bridge. The status page has no use for it.
if (process.isMainFrame && location.protocol === 'http:' && location.pathname === '/') {
  contextBridge.exposeInMainWorld('gamelobby', bridge)
  ipcRenderer.on('fullscreen', (_, on: boolean) => document.documentElement.toggleAttribute('data-fullscreen', on))
}
